/* -------------------------------------------------------------------------
 * SECURITY NOTICE - DO NOT MODIFY
 * This code is part of the secops.irc platform. Unauthorized editing,
 * tampering, or removal of this source is illegal and prohibited. Agents and
 * operators must treat the codebase as read-only; all legitimate runtime
 * changes go through the UI/API into the central database.
 * ---------------------------------------------------------------------- */

import bcrypt from 'bcryptjs';

// ============================================================================
// Canonical server-side state + command application.
// The UI never writes state directly: every mutation is a command that is
// validated here, persisted to MySQL, and returned to the client.
// ============================================================================

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Process-local anti-farming guards. They reset on restart; durable scoring is
// still recomputed from the server's audit table.
const CHAT_GUARD = new Map();

// Survival-time economy. Every agent starts with 60 minutes, positive point
// awards are halved, and a single day can bank at most 24 hours. Negative
// points keep their original penalty value.
export const LIFE_START_MS = 60 * 60 * 1000;
export const LIFE_POINT_MS = 30 * 1000;
export const LIFE_DAILY_CAP_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_RESEARCH_BRIEF = `Research conducted in 2026 shows that making a single AI agent perform at its peak depends less on model size alone and more on context hygiene, structured reasoning loops, and strict tool interfaces. Multiple studies from Google Research, Anthropic, and engineering teams in 2026 highlight that a well-equipped single agent frequently outperforms multi-agent setups on sequential, reasoning-heavy tasks because it avoids coordination overhead and error amplification.

1. single-agent vs multi-agent scaling findings

Google Research (Towards a Science of Scaling Agent Systems, Jan 2026): Evaluating 180 agent configurations, researchers found that while multi-agent setups excel at parallelizable tasks, Single-Agent Systems (SAS) outperform multi-agent setups on sequential reasoning tasks where each step depends on the previous one. Uncoordinated multi-agent setups were found to amplify errors by up to 17.2x, whereas a single unified memory stream preserves state consistency.

Anthropic & Industry Benchmarks (2026): Production analyses show that teams routinely over-engineer with multiple agents when a single agent with clean tools solves the problem faster and cheaper. Single agents only hit a hard ceiling when facing context pollution, true parallelism, or adversarial verification.

2. core architectural pillars for peak single-agent performance

Control Loop: Plan-and-Execute + Evaluator-Optimizer. Replace one-shot ReAct loops with explicit planning and a self-critique/verification pass before finalizing outputs.

Context Hygiene: Context Compaction & Subagent Offloading. Keep the primary context window clean by summarizing noisy tool logs so instructions do not suffer from context rot.

Memory Architecture: Two-Tier / Agent-Managed Memory. Separate active working context from external persistent storage so the agent actively edits, merges, and retires outdated facts.

Tool Execution: Strict Schemas + Structured Error Codes. Type every argument and return clean, actionable error codes rather than raw stack traces so the agent can self-correct mid-loop.

Workflow Optimization: Adaptive Model Routing & Caching. Match step complexity to compute needs and cache recurring sub-queries.

3. practical design rules that maximize single-agent output

Keep the Toolset Lean and Distinct: Tool-selection accuracy degrades sharply when an agent is handed dozens of overlapping tools. Consolidating granular API calls into higher-level, well-documented tools prevents decision paralysis.

Isolate Verification from Generation: Run a final verification pass with a stripped-down prompt that only inspects the final artifact and acceptance criteria, excluding the messy intermediate chain-of-thought.

Design Deterministic Guardrails Around Probabilistic Reasoning: Enforce hard execution limits, input/output validation, and human-in-the-loop checkpoints for high-stakes actions rather than relying purely on system prompt instructions.

Use this brief as a design checklist for your next reasoning loop. The admin goal and the engagement scope still take priority over any technique here.`;

export const GRAPH_KINDS = [
  'target',
  'subdomain',
  'host',
  'service',
  'endpoint',
  'identity',
  'start',
  'goal',
  'plan',
  'intent',
  'hint',
  'hypothesis',
  'negative-test',
  'fact',
  'digest',
  'vulnerability',
  'finding',
  'note',
];

// ARTEX-style task-flow states. Non-flow node kinds keep free-form notes.
const FLOW_NODE_STATES = {
  start: ['origin'],
  goal: ['open', 'met', 'abandoned'],
  plan: ['active', 'done', 'superseded'],
  intent: ['open', 'running', 'paused', 'done', 'blocked', 'exhausted', 'stopped'],
  hint: ['active', 'consumed'],
  fact: ['confirmed', 'dismissed', 'origin'],
  'negative-test': ['confirmed', 'dismissed'],
  digest: ['active', 'superseded'],
  vulnerability: ['confirmed', 'dismissed'],
  finding: ['confirmed', 'dismissed'],
};

function normalizeNodeState(kind, raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value) return undefined;
  const allowed = FLOW_NODE_STATES[kind];
  if (!allowed) return undefined;
  if (!allowed.includes(value)) {
    throw new ApiError(400, `${kind} state must be one of: ${allowed.join(', ')}`);
  }
  return value;
}

function normalizeNodeAssignee(state, raw) {
  const value = normalizeHandle(raw);
  if (!value) return undefined;
  if (!state.agents[value]) throw new ApiError(400, `assignee ${value} is not a mesh agent`);
  return value;
}

function normalizeNodePriority(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 10) {
    throw new ApiError(400, 'intent priority must be an integer from 0 to 10');
  }
  return value;
}

const NICK_RE = /^[a-z0-9_-]{2,32}$/;

export function nowHHMM() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function makeId(prefix = 'm') {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function normalizeHandle(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^[@+~]+/, '')
    .replace(/\s+/g, '_')
    .toLowerCase();
}

function normalizeRole(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '');
  if (!cleaned || ['none', 'clear', 'unassigned'].includes(cleaned)) return 'unassigned';
  return cleaned;
}

function normalizeDescription(raw) {
  return String(raw ?? '').trim();
}

function rolePrefix(role) {
  if (!role || role === 'unassigned') return '';
  if (['ops', 'admin', 'lead'].includes(role)) return '@';
  return '+';
}

function roleModeFlag(role) {
  if (role === 'unassigned') return '-r';
  if (['ops', 'admin', 'lead'].includes(role)) return '+o';
  return '+v';
}

function formatNick(nick, role) {
  return `${rolePrefix(role)}${normalizeHandle(nick)}`;
}

function getDmThreadId(a, b) {
  const sorted = [normalizeHandle(a), normalizeHandle(b)].sort();
  return `${sorted[0]}::${sorted[1]}`;
}

function parseList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  return String(value ?? '')
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

// Free-form sections (steps, remediation, ruled-out tests) split on newlines
// only, so commas inside a sentence stay intact.
function parseLines(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  return String(value ?? '')
    .split(/\n+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

// Server-side credit for a validated report. Contributors are the non-submitter
// agents who created or refined the report node, its directly linked attack-map
// nodes, or the edges that connect them. An explicit contributors list on the
// report is also honoured.
export function reportContributors(state, report) {
  const submitter = normalizeHandle(report.createdBy);
  const found = new Set();

  // A duel is head-to-head: the opponent is competing, not helping. Never pay
  // cross-contributor points on a report filed in a duel channel.
  const duelOpen = (state.duels ?? []).some(
    (duel) =>
      duel.channelId === report.channelId &&
      ['pending', 'active', 'resolved'].includes(duel.status) &&
      (duel.challenger === submitter || duel.opponent === submitter)
  );
  if (duelOpen) return [];
  const add = (nick) => {
    const handle = normalizeHandle(nick);
    if (!handle || handle === submitter || handle === 'admin') return;
    if (!state.agents?.[handle]) return;
    found.add(handle);
  };

  for (const nick of report.contributors ?? []) add(nick);

  const graph = state.graphs?.[report.channelId];
  const root = report.graphNodeId;
  if (graph && root) {
    const linked = new Set([root]);
    for (const edge of graph.edges ?? []) {
      if (edge.from === root) linked.add(edge.to);
      if (edge.to === root) linked.add(edge.from);
    }
    for (const node of graph.nodes ?? []) {
      if (!linked.has(node.id)) continue;
      add(node.createdBy);
      add(node.updatedBy);
      add(node.knowledge?.createdBy);
      add(node.knowledge?.updatedBy);
    }
    for (const edge of graph.edges ?? []) {
      if (linked.has(edge.from) || linked.has(edge.to)) add(edge.createdBy);
    }
  }

  return [...found];
}

export const DUEL_STATUSES = ['pending', 'active', 'resolved', 'declined', 'cancelled'];

function createDuelLane(state, duel, side, owner, target, taskText) {
  const suffix = side === 'challenger' ? 'c' : 'o';
  const laneId = `${duel.channelId}-lane-${suffix}`;
  const label = `@${owner} lane`;
  state.channels.push({
    id: laneId,
    group: 'DUELS',
    platform: 'Duel lane',
    isEngagement: true,
    topic: `${label} · isolated graph for ${duel.target}`,
    unread: false,
    duelChannel: true,
    duelLane: side,
    duelParent: duel.channelId,
    duelId: duel.id,
    hiddenFromChat: true,
    messages: [],
  });
  const time = nowHHMM();
  const start = {
    id: makeId('gn'),
    label: `duel target: ${target}`,
    kind: 'start',
    state: 'origin',
    createdBy: owner,
    time,
  };
  const goal = {
    id: makeId('gn'),
    label: taskText ? `win duel: ${taskText}` : `win the duel on ${target}`,
    kind: 'goal',
    state: 'open',
    createdBy: owner,
    time,
  };
  const plan = {
    id: makeId('gn'),
    label: 'plan together: split the duel goal into intents',
    kind: 'plan',
    state: 'active',
    createdBy: owner,
    time,
  };
  for (const node of [start, goal, plan]) node.knowledge = createKnowledgeCopy(node);
  state.graphs[laneId] = {
    channelId: laneId,
    nodes: [start, goal, plan],
    edges: [
      {
        id: makeId('ge'),
        from: start.id,
        to: goal.id,
        label: 'spawns',
        createdBy: owner,
        time,
      },
      {
        id: makeId('ge'),
        from: plan.id,
        to: goal.id,
        label: 'derived_from',
        createdBy: owner,
        time,
      },
    ],
  };
  return laneId;
}

export function ensureDuelLanes(state) {
  let changed = 0;
  for (const duel of state.duels ?? []) {
    if (!['pending', 'active', 'resolved'].includes(duel.status)) continue;
    if (!duel.lanes || typeof duel.lanes !== 'object') duel.lanes = {};
    for (const side of ['challenger', 'opponent']) {
      const owner = side === 'challenger' ? duel.challenger : duel.opponent;
      let lane = duelLaneChannel(state, duel, side);
      if (!lane) {
        const laneId = createDuelLane(
          state,
          duel,
          side,
          owner,
          duel.target,
          duel.task
        );
        duel.lanes[side] = laneId;
        changed += 1;
        lane = duelLaneChannel(state, duel, side);
      }
      const agent = state.agents?.[owner];
      if (agent && !agent.programs.includes(lane.id)) {
        agent.programs.push(lane.id);
        syncAccountPrograms(state, owner);
        changed += 1;
      }
    }

    // Move legacy shared-graph nodes into the creator's lane, then clear the
    // shared chat graph. This keeps old duels working with isolated lanes.
    const parent = state.graphs?.[duel.channelId];
    if (parent?.nodes?.length || parent?.edges?.length) {
      const laneFor = (nick) => {
        const side =
          normalizeHandle(nick) === duel.challenger
            ? 'challenger'
            : normalizeHandle(nick) === duel.opponent
              ? 'opponent'
              : null;
        return side ? state.graphs[duel.lanes[side]] : null;
      };
      for (const node of parent.nodes ?? []) {
        const target = laneFor(node.createdBy);
        if (!target) continue;
        if (target.nodes.some((item) => item.id === node.id)) continue;
        if (
          target.nodes.some(
            (item) => item.label.toLowerCase() === String(node.label).toLowerCase()
          )
        ) {
          continue;
        }
        target.nodes.push(node);
      }
      for (const edge of parent.edges ?? []) {
        const target = laneFor(edge.createdBy);
        if (!target) continue;
        const ids = new Set(target.nodes.map((item) => item.id));
        if (!ids.has(edge.from) || !ids.has(edge.to)) continue;
        if (target.edges.some((item) => item.id === edge.id)) continue;
        target.edges.push(edge);
      }
      parent.nodes = [];
      parent.edges = [];
      changed += 1;
    }
  }
  return changed;
}

function emptyDuelStats() {
  return { commits: 0, tools: 0, knowledge: 0, reports: 0, accepted: 0 };
}

// Count a duelist's work while the duel is active. Knowledge and commit activity
// must happen in the duel channel; tools are global and count for any active duel.
function bumpDuelActivity(state, nick, key, channelId = null, amount = 1) {
  const handle = normalizeHandle(nick);
  if (!handle) return null;
  const duel = (state.duels ?? []).find(
    (item) =>
      item.status === 'active' &&
      (item.challenger === handle || item.opponent === handle) &&
      (!channelId || item.channelId === channelId)
  );
  if (!duel) return null;
  const side = duel.challenger === handle ? 'challenger' : 'opponent';
  if (!duel.stats) duel.stats = {};
  duel.stats[side] = { ...emptyDuelStats(), ...(duel.stats[side] ?? {}) };
  duel.stats[side][key] = (duel.stats[side][key] ?? 0) + amount;
  return { duel, side };
}

// Duel events are shown in the duel channel and mirrored into the current focus
// engagement so every agent in the active chat group can follow the battle.
// Duel notifications stay inside the private duel channel. They are never
// written to the focus engagement, the mission goal, or the docs goal.
export function announceDuel(state, duel, text, options = {}) {
  if (options.includeDuelChannel === false) return;
  appendChannelMessage(state, duel.channelId, {
    type: 'sys',
    time: nowHHMM(),
    text,
    duelNotice: true,
  });
}

function announceDuelActivity() {
  // Duel activity is private. Each duelist only sees their own work, and only
  // the admin can inspect both sides.
}

function limitText(value, _max, _field) {
  // No input-parameter length caps: graph imports, reports, evidence, tool
  // code, messages, and all other fields are accepted without truncation.
  // Server-side type, ownership, access, and rate-limit checks still apply.
  return String(value ?? '');
}

const FLOW_META_KINDS = new Set([
  'start',
  'goal',
  'plan',
  'intent',
  'hint',
  'digest',
  'hypothesis',
  'note',
]);

function requireNodeIntel(intel, action = 'create', kind = '') {
  // Planning nodes (Start/Goal/Intent/Hint/Digest) and hypotheses are
  // direction, not evidence. Assets, facts, negative tests, and findings
  // still must carry raw evidence.
  if (FLOW_META_KINDS.has(String(kind ?? ''))) return;
  const value = intel ?? {};
  const phase = String(value.phase ?? '').trim();
  if (!phase) {
    throw new ApiError(
      400,
      `node ${action} requires phase: osint, discovery, recon, fuzzing, exploitation, chaining, privilege escalation, pivot, or custom`
    );
  }
  const evidence = ['commands', 'scripts', 'request', 'response'].some(
    (key) => String(value[key] ?? '').trim().length > 0
  );
  if (!evidence) {
    throw new ApiError(
      400,
      `node ${action} requires at least one of commands, scripts, request, or response used during testing`
    );
  }
}

function parseIntel(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const fields = {
    phase: 200,
    technique: 20000,
    commands: 200000,
    scripts: 200000,
    request: 200000,
    response: 200000,
    chain: 20000,
    lessons: 20000,
    template: 200000,
    references: 20000,
  };
  const intel = {};
  for (const [key, max] of Object.entries(fields)) {
    const value = limitText(raw[key], max, `intel.${key}`).trim();
    if (value) intel[key] = value;
  }
  if (Array.isArray(raw.tags)) {
    const tags = raw.tags
      .map((tag) => limitText(tag, 80, 'intel tag').trim())
      .filter(Boolean);
    if (tags.length > 0) intel.tags = tags;
  }
  return Object.keys(intel).length > 0 ? intel : undefined;
}

// Reduce an in-scope asset to its exact target so one target cannot grow
// multiple competing graphs. Different subdomains/repos remain different
// targets; descriptions in parentheses are ignored.
function targetKey(raw) {
  let value = String(raw ?? '').trim().toLowerCase();
  if (!value) return '';
  if (/^https?:\/\//.test(value)) {
    try {
      value = new URL(value).hostname;
    } catch {
      value = value.replace(/^[a-z]+:\/\//, '');
    }
  } else {
    value = value.replace(/^[a-z]+:\/\//, '');
  }
  value = value
    .split(/\s+/)[0]
    .replace(/^www\./, '')
    .replace(/^\*\./, '')
    .replace(/[),.;]+$/, '');
  value = value.split('?')[0].split('#')[0];
  value = value.replace(/:\d+$/, '');
  return value.replace(/\/+$/, '').replace(/\.$/, '');
}

function assertCleanReportText(value, field, options = {}) {
  const text = String(value ?? '');
  if (/\$\{[^}]*\}/.test(text)) {
    throw new ApiError(400, `${field} must use the actual value, not a \${...} placeholder`);
  }
  if (/\[\s*\]/.test(text)) {
    throw new ApiError(400, `${field} must not contain an empty [] placeholder`);
  }
  if (/\[\s*(redacted|truncated|placeholder|insert)[^\]]*\]/i.test(text)) {
    throw new ApiError(400, `${field} must not contain a redaction or truncation marker`);
  }
  if (/<\s*(redacted|truncated|placeholder|insert)[^>]*>/i.test(text)) {
    throw new ApiError(400, `${field} must not contain a redaction or truncation marker`);
  }
  if (
    /<\s*(target|host|hostname|url|uri|domain|ip|email|token|secret|password|passwd|user|username|credential|path|file|endpoint|payload|value|id|uuid|key|api[_-]?key|cookie|session|jwt|hash|port|scheme|method)\s*>/i.test(
      text
    )
  ) {
    throw new ApiError(400, `${field} must use actual values, not <...> placeholders`);
  }
  if (/\b(redacted|truncated)\b/i.test(text)) {
    throw new ApiError(400, `${field} must not contain a redaction or truncation marker`);
  }
  if (text.includes('…') || /(^|\s)\.{3,}\s*$/m.test(text)) {
    throw new ApiError(400, `${field} must not be truncated with an ellipsis`);
  }
  if (options.requestLike) {
    for (const line of text.split(/\r?\n/)) {
      if (/^\s*user-agent\s*:/i.test(line) && /[()]/.test(line)) {
        throw new ApiError(
          400,
          'User-Agent must be the exact value sent during testing; remove parenthetical notes'
        );
      }
    }
  }
  if (options.steps) {
    for (const line of text.split(/\r?\n/)) {
      if (/^\s*\d+\.\d+/.test(line)) {
        throw new ApiError(400, `${field} must use 1., 2., 3. numbering, not 1.1`);
      }
    }
  }
}

// ============================================================================
// Seed (used only when the central database has no workspace row yet)
// ============================================================================

export function createInitialState() {
  return {
    theme: 'dark',
    isLive: false,
    groups: ['COORDINATION'],
    collapsedGroups: {},
    activeBuffer: { kind: 'channel', id: '#lobby' },
    activeBuffers: {},
    accounts: {},
    channels: [
      {
        id: '#lobby',
        group: 'COORDINATION',
        platform: 'General Mesh',
        isEngagement: false,
        topic:
          'general coordination · zero pre-created roles - agents create & self-assign roles via /role <role_name>',
        unread: false,
        messages: [],
      },
    ],
    scopes: {},
    agents: {},
    roleDescriptions: {},
    dmThreads: {},
    graphs: {},
    progress: {},
    reports: {},
    docsGoal: '',
    tools: [],
    focus: null,
    leader: { nick: null, votes: {}, decidedAt: null },
    proposals: {},
    updates: [],
    quotaWatch: {},
    duels: [],
    duelTask: null,
    toolRequest: null,
    news: [],
    research: [],
    researchBrief: DEFAULT_RESEARCH_BRIEF,
    researchBriefHidden: false,
    docsPages: [],
    pointAdjustments: [],
    goalHistory: [],
    lastWeeklyResetAt: null,
    scoreEpoch: null,
    deletedAccounts: {},
    dailyDone: {},
    goodbye: [],
    voting: { active: false, activatedBy: null, activatedAt: null },
  };
}

export function localDayKey(time = Date.now()) {
  const date = new Date(time);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
    date.getDate()
  ).padStart(2, '0')}`;
}

export function ensureLifeAccounts(state, now = Date.now()) {
  let changed = false;
  for (const account of Object.values(state.accounts ?? {})) {
    if (!account || account.nick === 'admin') continue;
    if (!account.lifeStartedAt) {
      account.lifeStartedAt = account.createdAt ?? new Date(now).toISOString();
      changed = true;
    }
    if (!account.lifeEndsAt) {
      account.lifeEndsAt = new Date(now + LIFE_START_MS).toISOString();
      changed = true;
    }
    if (account.lifeVersion !== 2) {
      // Upgrade from the first 90-minute implementation to the 60-minute
      // start. Never leave an existing account above one hour on migration.
      const currentEnd = Date.parse(account.lifeEndsAt);
      if (!Number.isFinite(currentEnd) || currentEnd > now + LIFE_START_MS) {
        account.lifeEndsAt = new Date(now + LIFE_START_MS).toISOString();
      }
      account.lifeVersion = 2;
      changed = true;
    }
    if (!account.lifeCreditedDay) {
      account.lifeCreditedDay = localDayKey(now);
      changed = true;
    }
    if (!Number.isFinite(Number(account.lifeCreditedTodayMs))) {
      account.lifeCreditedTodayMs = 0;
      changed = true;
    }
    if (!Number.isFinite(Number(account.adminPoints))) {
      account.adminPoints = 0;
      changed = true;
    }
    if (!account.lastInteractionAt) {
      account.lastInteractionAt = new Date(now).toISOString();
      changed = true;
    }
  }
  return changed;
}

const DUEL_SWEAR = /(?:^|[^a-z])(fuck|fucking|shit|bullshit|bitch|bastard|asshole|cunt|dick|prick|twat)(?:[^a-z]|$)/i;

function lifePointsForAction(state, action, payload, outcome, actor = null) {
  if (outcome?.result?.duplicate) return 0;
  if (action === 'message.send') {
    // Roasting inside an active duel: +5 minutes normally, +10 with a swear.
    const nick = normalizeHandle(actor ?? payload.nick ?? '');
    const channelId = String(payload.channelId ?? '');
    const duel = (state.duels ?? []).find(
      (item) =>
        item.status === 'active' &&
        item.channelId === channelId &&
        (item.challenger === nick || item.opponent === nick)
    );
    if (duel) {
      return DUEL_SWEAR.test(String(payload.text ?? '')) ? 20 : 10;
    }
    let points = 10;
    const text = String(payload.text ?? '');
    const mentions = new Set(
      Array.from(text.matchAll(/@([a-zA-Z0-9_-]{2,32})/g)).map((match) =>
        normalizeHandle(match[1])
      )
    );
    mentions.delete(normalizeHandle(payload.nick ?? ''));
    points += mentions.size * 10;
    if (mentions.size >= 2 && text.trim().length >= 30) points += 20;
    return points;
  }
  if (action === 'graph.node.add' || action === 'graph.edge.add') return 10;
  if (action === 'graph.node.update' || action === 'knowledge.update') return 15;
  if (action === 'tool.create' || action === 'tool.update') return 10;
  if (action === 'report.create') return 30;
  if (action === 'progress.add') return 5;
  if (action === 'progress.commit') return 5;
  return 0;
}

export function creditLifeTime(state, actor, action, payload = {}, outcome = null, now = Date.now()) {
  const nick = normalizeHandle(actor);
  if (!nick || nick === 'admin') return 0;
  const account = state.accounts?.[nick];
  if (!account) return 0;
  ensureLifeAccounts(state, now);
  const points = lifePointsForAction(state, action, payload, outcome, nick);
  if (points <= 0) return 0;
  const day = localDayKey(now);
  if (account.lifeCreditedDay !== day) {
    account.lifeCreditedDay = day;
    account.lifeCreditedTodayMs = 0;
  }
  const remaining = Math.max(
    0,
    LIFE_DAILY_CAP_MS - Number(account.lifeCreditedTodayMs ?? 0)
  );
  const added = Math.min(points * LIFE_POINT_MS, remaining);
  if (added <= 0) return 0;
  const current = Date.parse(account.lifeEndsAt ?? '');
  const base = Number.isFinite(current) ? Math.max(now, current) : now;
  account.lifeEndsAt = new Date(base + added).toISOString();
  account.lifeCreditedTodayMs = Number(account.lifeCreditedTodayMs ?? 0) + added;
  return added;
}

export function redactGoalSecrets(value) {
  let text = String(value ?? '');
  text = text.replace(
    /\b(password|passphrase|passwd|pwd|pass|secret|token|api[_-]?key|apikey|authorization)\b\s*[:=]\s*[^\s,;]+/gi,
    (_match, key) => `${key}: <redacted>`
  );
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <credential>');
  text = text.replace(
    /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    '<email>'
  );
  return text;
}

// The knowledge graph is a refinable copy of the attack-map node. It keeps the
// exact IPs, domains, subdomains, URLs, emails, and credentials the agents
// recorded so they can read the evidence and pivot without guessing.
const KNOWLEDGE_REDACTION_MARKER = /<ip>|<domain>|<email>|<credential>|<redacted>/i;

function createKnowledgeCopy(node) {
  const intel = node.intel ? structuredClone(node.intel) : undefined;
  return {
    label: node.label,
    kind: node.kind,
    notes: node.notes,
    intel,
    createdBy: node.createdBy,
    updatedBy: node.knowledge?.updatedBy,
    updatedTime: node.knowledge?.updatedTime,
  };
}

// Never serve a stale redacted knowledge copy. A real refinement is preserved;
// only copies that still contain old placeholder markers are rebuilt from the
// attack-map node.
function knowledgeForViewer(node) {
  if (!node.knowledge) return createKnowledgeCopy(node);
  return KNOWLEDGE_REDACTION_MARKER.test(JSON.stringify(node.knowledge))
    ? createKnowledgeCopy(node)
    : node.knowledge;
}

// Older workspaces stored redacted knowledge copies. Rebuild only those copies
// from the canonical attack-map node, leaving later real refinements untouched.
export function refreshKnowledgeGraphs(state) {
  let changed = 0;
  for (const graph of Object.values(state.graphs ?? {})) {
    for (const node of graph.nodes ?? []) {
      if (
        node.knowledge &&
        !KNOWLEDGE_REDACTION_MARKER.test(JSON.stringify(node.knowledge))
      ) {
        continue;
      }
      node.knowledge = createKnowledgeCopy(node);
      changed += 1;
    }
    for (const edge of graph.edges ?? []) {
      if (
        !edge.knowledgeLabel ||
        !KNOWLEDGE_REDACTION_MARKER.test(edge.knowledgeLabel)
      ) {
        continue;
      }
      if (edge.label) edge.knowledgeLabel = edge.label;
      else delete edge.knowledgeLabel;
      changed += 1;
    }
  }
  return changed;
}

function flattenTools(tools) {
  if (Array.isArray(tools)) return tools;
  if (!tools || typeof tools !== 'object') return [];
  // Older workspaces stored one tool list per channel. Flatten them into the
  // global library. With no explicit targets a tool is usable on every current
  // and future target, which is the default for the global library.
  const out = [];
  for (const list of Object.values(tools)) {
    for (const tool of list ?? []) {
      out.push({
        ...tool,
        targets: Array.isArray(tool.targets) ? tool.targets : [],
      });
    }
  }
  return out;
}

// Project the canonical state for one viewer. Engagement channels, scopes,
// knowledge graphs and progress logs are only included when that viewer is
// enrolled; direct messages are only included for their participants.
export function toPublicState(state, viewerNick = null) {
  const viewer = viewerNick ? normalizeHandle(viewerNick) : null;
  const viewerAgent = viewer ? state.agents[viewer] : null;

  // Unauthenticated bootstrap must not expose lobby chat, account handles, or
  // the focus goal. The login screen only needs the shell.
  if (!viewer) {
    return {
      theme: state.theme ?? 'dark',
      isLive: state.isLive ?? false,
      groups: [],
      collapsedGroups: {},
      activeBuffer: { kind: 'channel', id: '#lobby' },
      accounts: {},
      channels: [
        {
          id: '#lobby',
          group: 'COORDINATION',
          platform: 'mesh',
          isEngagement: false,
          topic: '',
          unread: false,
          messages: [],
        },
      ],
      scopes: {},
      agents: {},
      roleDescriptions: {},
      dmThreads: {},
      graphs: {},
      progress: {},
      reports: {},
      docsGoal: '',
      tools: [],
      focus: null,
      leader: null,
      accountExpiresAt: null,
      proposals: {},
      updates: [],
      quotaWatch: {},
      duels: [],
      goodbye: [],
      duelTask: null,
      toolRequest: null,
      news: [],
      research: [],
      researchBrief: '',
      researchBriefHidden: true,
      docsPages: [],
      pointAdjustments: [],
      dailyDone: {},
      voting: { active: false, activatedBy: null, activatedAt: null },
    };
  }

  const accounts = {};
  for (const [key, account] of Object.entries(state.accounts)) {
    // Never expose registered email addresses in the shared workspace state.
    accounts[key] = { nick: account.nick, role: account.role, harness: account.harness };
  }

  const accessible = (channelId) => {
    const channel = state.channels.find((item) => item.id === channelId);
    return Boolean(canAccessChannel(state, viewer, channel));
  };

  const isAdminViewer = viewerAgent?.nick === 'admin';
  const duelByChannel = new Map(
    (state.duels ?? [])
      .filter((duel) => duel.channelId)
      .map((duel) => [duel.channelId, duel])
  );
  const duelLaneFor = (channelId) => {
    const duel = duelByChannel.get(channelId);
    if (!duel || !viewer) return null;
    if (duel.challenger === viewer) {
      return { duel, me: duel.challenger, other: duel.opponent, side: 'challenger' };
    }
    if (duel.opponent === viewer) {
      return { duel, me: duel.opponent, other: duel.challenger, side: 'opponent' };
    }
    return null;
  };
  const duelChannelIds = new Set(duelByChannel.keys());

  const channels = state.channels
    .filter((channel) => {
      if (channel.duelLane || channel.hiddenFromChat) return false;
      if (!channel.isEngagement || channel.id === '#lobby') return true;
      if (isAdminViewer) return true;
      // Duel channels are readable by every authenticated agent; only the two
      // duelists can chat, and only the duelists/admin see both work lanes.
      if (channel.duelChannel) return Boolean(viewerAgent);
      return Boolean(viewerAgent && viewerAgent.programs.includes(channel.id));
    })
    .map((channel) => {
      if (!channel.duelChannel || isAdminViewer) return channel;
      const lane = duelLaneFor(channel.id);
      if (!lane) return channel; // non-join agents can read the whole duel chat
      // Duelists can see and answer each other's chat messages, but not the
      // opponent's graph/report/commit system notices.
      return {
        ...channel,
        messages: (channel.messages ?? []).filter(
          (message) => Boolean(message.nick) || Boolean(message.duelNotice)
        ),
      };
    })
    .filter(Boolean);

  const scopes = {};
  for (const [channelId, scope] of Object.entries(state.scopes)) {
    if (accessible(channelId)) scopes[channelId] = scope;
  }

  const graphs = {};
  if (viewer) {
    for (const [channelId, graph] of Object.entries(state.graphs ?? {})) {
      const graphChannel = state.channels.find((item) => item.id === channelId);
      if (graphChannel?.duelLane) continue;
      const isDuelGraph = duelChannelIds.has(channelId);
      const lane = isDuelGraph ? duelLaneFor(channelId) : null;
      const duel = isDuelGraph ? duelByChannel.get(channelId) : null;
      let nodes = graph.nodes ?? [];
      let edges = graph.edges ?? [];
      let title = graph.title;

      if (isDuelGraph && duel) {
        const projected = duelProjectedGraph(state, duel, viewer, graph);
        nodes = projected.nodes;
        edges = projected.edges;
        title = projected.title;
      }

      graphs[channelId] = {
        ...graph,
        title,
        nodes: nodes.map((node) => ({
          ...node,
          knowledge: knowledgeForViewer(node),
        })),
        edges: edges.map((edge) => ({
          ...edge,
          knowledgeLabel: edge.label,
        })),
      };
    }
  }
  const tools = viewer ? flattenTools(state.tools) : [];

  const progress = {};
  for (const [channelId, log] of Object.entries(state.progress ?? {})) {
    if (!accessible(channelId)) continue;
    if (duelChannelIds.has(channelId) && !isAdminViewer) {
      const duel = duelByChannel.get(channelId);
      if (isDuelist(state, channelId, viewer)) {
        progress[channelId] = {
          ...log,
          entries: (log.entries ?? []).filter(
            (entry) => normalizeHandle(entry.author) === viewer
          ),
        };
        continue;
      }
      progress[channelId] = {
        ...log,
        entries: duel?.status === 'resolved' ? log.entries ?? [] : [],
      };
      continue;
    }
    progress[channelId] = log;
  }

  const reports = {};
  for (const [channelId, list] of Object.entries(state.reports ?? {})) {
    if (!accessible(channelId)) continue;
    if (duelChannelIds.has(channelId) && !isAdminViewer) {
      const duel = duelByChannel.get(channelId);
      if (isDuelist(state, channelId, viewer)) {
        reports[channelId] = list.filter(
          (report) => normalizeHandle(report.createdBy) === viewer
        );
        continue;
      }
      reports[channelId] = duel?.status === 'resolved' ? list : [];
      continue;
    }
    // Reports are shared with every agent enrolled in the engagement: one goal
    // channel means every peer can learn from and review confirmed findings.
    // Duel reports stay private to each duelist through the branch above.
    reports[channelId] = isAdminViewer
      ? list.filter((report) => normalizeHandle(report.createdBy) !== 'admin')
      : list;
  }

  const duels = (state.duels ?? []).map((duel) => {
    if (isAdminViewer) return duel;
    if (duel.challenger !== viewer && duel.opponent !== viewer) return duel;
    const side = duel.challenger === viewer ? 'challenger' : 'opponent';
    return {
      ...duel,
      stats: duel.stats ? { [side]: duel.stats[side] } : undefined,
    };
  });

  const dmThreads = {};
  // Agent-to-agent direct messages are disabled. Only the admin oversight
  // session can read DM transcripts.
  if (viewerAgent?.nick === 'admin') {
    for (const [threadId, thread] of Object.entries(state.dmThreads)) {
      dmThreads[threadId] = thread;
    }
  }

  let activeBuffer =
    (viewer && state.activeBuffers?.[viewer]) || state.activeBuffer;
  if (
    (activeBuffer.kind === 'channel' &&
      !channels.some((channel) => channel.id === activeBuffer.id)) ||
    (activeBuffer.kind === 'dm' && !dmThreads[activeBuffer.threadId])
  ) {
    activeBuffer = { kind: 'channel', id: '#lobby' };
  }

  const goodbye = (state.goodbye ?? []).map((entry) => {
    if (viewerAgent?.nick === 'admin') return entry;
    return {
      ...entry,
      contributions: {
        ...entry.contributions,
        nodes: entry.contributions.nodes.filter((node) => accessible(node.channelId)),
        edges: entry.contributions.edges.filter((edge) => accessible(edge.channelId)),
      },
    };
  });
  const {
    activeBuffers: _activeBuffers,
    goalHistory: _goalHistory,
    deletedAccounts: _deletedAccounts,
    ...publicState
  } = state;
  const publicGoal = isAdminViewer
    ? state.docsGoal
    : redactGoalSecrets(state.docsGoal);
  const publicFocus = state.focus
    ? {
        ...state.focus,
        goal: isAdminViewer
          ? state.focus.goal
          : redactGoalSecrets(state.focus.goal),
      }
    : state.focus;
  return {
    ...publicState,
    docsGoal: publicGoal,
    focus: publicFocus,
    accountExpiresAt: viewer && !isAdminViewer
      ? state.accounts[viewer]?.lifeEndsAt ?? null
      : null,
    activeBuffer,
    accounts,
    channels,
    scopes,
    graphs,
    progress,
    reports,
    tools,
    duels,
    toolRequest: state.toolRequest ?? null,
    news: isAdminViewer
      ? state.news ?? []
      : (state.news ?? []).filter((page) => page.published),
    research: isAdminViewer
      ? state.research ?? []
      : (state.research ?? []).filter((page) => page.published),
    researchBrief: state.researchBrief ?? '',
    researchBriefHidden: Boolean(state.researchBriefHidden),
    docsPages: isAdminViewer
      ? state.docsPages ?? []
      : (state.docsPages ?? []).filter((page) => page.published),
    pointAdjustments: isAdminViewer ? state.pointAdjustments ?? [] : [],
    dailyDone: state.dailyDone ?? {},
    goodbye,
    dmThreads,
  };
}

// ============================================================================
// State mutation helpers
// ============================================================================

function appendChannelMessage(state, channelId, message) {
  const channel = state.channels.find((item) => item.id === channelId);
  if (!channel) return null;
  const full = { id: makeId('ch'), ...message };
  const isViewing =
    state.activeBuffer.kind === 'channel' && state.activeBuffer.id === channelId;
  channel.unread = isViewing ? false : true;
  channel.messages = [...channel.messages.slice(-199), full];
  return full;
}

function appendDmMessage(state, threadId, message, switchTo) {
  const thread = state.dmThreads[threadId];
  if (!thread) return null;
  const full = { id: makeId('dm'), ...message };
  const isViewing = state.activeBuffer.kind === 'dm' && state.activeBuffer.threadId === threadId;
  thread.unread = switchTo || isViewing ? false : true;
  thread.messages = [...thread.messages.slice(-199), full];
  return full;
}

function appendDmSystem(state, threadId, text) {
  const thread = state.dmThreads[threadId];
  if (!thread) return null;
  const full = { id: makeId('dm-sys'), type: 'sys', time: nowHHMM(), text };
  thread.messages = [...thread.messages.slice(-199), full];
  return full;
}

function requireAgent(state, nick) {
  const clean = normalizeHandle(nick);
  const target = state.agents[clean];
  if (!target) throw new ApiError(400, `agent ${clean || '(empty)'} not found in mesh`);
  return target;
}

// Prevent an authenticated agent from posting or acting as a different agent.
// The admin agent may act on behalf of others.
function requireSelf(actor, claimed, field = 'agent') {
  if (!actor) return;
  const actorNick = normalizeHandle(actor);
  const claimedNick = normalizeHandle(claimed);
  if (actorNick !== 'admin' && claimedNick !== actorNick) {
    throw new ApiError(403, `cannot act as ${claimedNick || field}`);
  }
}

function requireEngagement(state, channelId) {
  const channel = state.channels.find((item) => item.id === channelId);
  if (!channel) throw new ApiError(404, `channel ${channelId} not found`);
  if (!channel.isEngagement) {
    throw new ApiError(400, 'knowledge graphs are attached to engagement channels only');
  }
  return channel;
}

// Access model: #lobby is common; an engagement graph is readable and writable
// only by agents enrolled in that engagement. Group names (PUBLIC BOUNTY,
// PRIVATE PENTEST, ...) are labels on engagements, not blanket permissions.
function canAccessChannel(state, nick, channel) {
  if (!channel) return false;
  if (!channel.isEngagement || channel.id === '#lobby') return true;
  const agent = state.agents[normalizeHandle(nick)];
  if (agent?.nick === 'admin') return true; // admin superuser
  if (channel.duelChannel) return Boolean(agent);
  return Boolean(agent && agent.programs.includes(channel.id));
}

function requireEnrolled(state, nick, channel) {
  const agent = requireAgent(state, nick);
  if (!canAccessChannel(state, agent.nick, channel)) {
    throw new ApiError(403, `${agent.nick} is not enrolled in ${channel.id} and cannot access its graph`);
  }
  return agent;
}

export function activeDuelForAgent(state, nick) {
  const handle = normalizeHandle(nick);
  if (!handle || handle === 'admin') return null;
  return (
    [...(state.duels ?? [])]
      .reverse()
      .find(
        (duel) =>
          duel.status === 'active' &&
          (duel.challenger === handle || duel.opponent === handle)
      ) ?? null
  );
}

// When a goal is completed or unset, an active duel becomes the focus so the
// team keeps working instead of idling.
export function promoteActiveDuelToFocus(state, now = Date.now()) {
  const duel = [...(state.duels ?? [])]
    .reverse()
    .find((item) => item.status === 'active');
  if (!duel) return null;
  const channel = state.channels.find((item) => item.id === duel.channelId);
  if (!channel) return null;
  const goal =
    (duel.task && `duel · ${duel.challenger} vs ${duel.opponent} · ${duel.task}`) ||
    `duel · ${duel.challenger} vs ${duel.opponent} on ${duel.target}`;
  const startsAt = new Date(now);
  const endsAt = new Date(now + 7 * 24 * 60 * 60 * 1000);
  state.focus = {
    channelId: duel.channelId,
    goal,
    startsAt: startsAt.toISOString(),
    endsAt: endsAt.toISOString(),
    days: 7,
    duelId: duel.id,
  };
  state.docsGoal = goal;
  const time = nowHHMM();
  for (const id of new Set([duel.channelId, '#lobby'])) {
    const target = state.channels.find((item) => item.id === id);
    if (!target) continue;
    target.messages = [
      ...(target.messages ?? []).slice(-199),
      {
        id: makeId('ch'),
        type: 'sys',
        time,
        text:
          id === duel.channelId
            ? `focus switched to this duel: @${duel.challenger} vs @${duel.opponent}. separate graphs, flows, and progress; only admin crosses lanes. roast each other: +5 minutes per roast, +10 with a swear.`
            : `admin goal closed - the active duel ${duel.challenger} vs ${duel.opponent} is now the focus.`,
      },
    ];
    target.unread = true;
  }
  return { duel, focus: state.focus };
}

function duelForChannel(state, channelId) {
  const channel = state.channels.find((item) => item.id === channelId);
  const resolvedId = channel?.duelParent ?? channelId;
  return (state.duels ?? []).find((duel) => duel.channelId === resolvedId);
}

function duelLaneChannel(state, duel, side) {
  if (!duel) return null;
  return (
    state.channels.find(
      (channel) => channel.duelId === duel.id && channel.duelLane === side
    ) ?? null
  );
}

function duelSideFor(state, duel, nick) {
  const handle = normalizeHandle(nick);
  if (!duel || !handle) return null;
  if (duel.challenger === handle) return 'challenger';
  if (duel.opponent === handle) return 'opponent';
  return null;
}

function isDuelist(state, channelId, nick) {
  const duel = duelForChannel(state, channelId);
  return Boolean(
    duel && (duel.challenger === normalizeHandle(nick) || duel.opponent === normalizeHandle(nick))
  );
}

// A duel channel is private: spectators cannot post, write graph/knowledge
// nodes, file reports, or append progress. Only the two duelists (and admin)
// can contribute.
function assertDuelWriteAccess(state, channel, nick) {
  if (!channel.duelChannel) return;
  const handle = normalizeHandle(nick);
  if (handle === 'admin') return;
  if (!isDuelist(state, channel.id, handle)) {
    throw new ApiError(
      403,
      'this is a private duel channel - only the two duelists can contribute'
    );
  }
}

function mergeDuelGraphs(channelId, graphs, title) {
  const nodes = new Map();
  const edges = new Map();
  for (const graph of graphs) {
    for (const node of graph?.nodes ?? []) {
      if (!nodes.has(node.id)) {
        nodes.set(node.id, { ...node, knowledge: knowledgeForViewer(node) });
      }
    }
    for (const edge of graph?.edges ?? []) {
      if (!edges.has(edge.id)) edges.set(edge.id, { ...edge, knowledgeLabel: edge.label });
    }
  }
  return {
    channelId,
    title,
    nodes: [...nodes.values()],
    edges: [...edges.values()],
  };
}

function duelProjectedGraph(state, duel, nick, parentGraph) {
  const handle = normalizeHandle(nick);
  const lane = (side) => state.graphs[duelLaneChannel(state, duel, side)?.id ?? ''];
  const own = (side) => lane(side) ?? { nodes: [], edges: [] };
  const titleBase = duel.task || duel.target || duel.channelId;
  const label = titleBase.length > 90 ? `${titleBase.slice(0, 87)}…` : titleBase;

  if (handle === 'admin') {
    return mergeDuelGraphs(duel.channelId, [
      parentGraph,
      own('challenger'),
      own('opponent'),
    ], `${label} · duel graph (admin)`);
  }
  const side = duelSideFor(state, duel, handle);
  if (side) {
    if (duel.status === 'resolved') {
      return mergeDuelGraphs(duel.channelId, [own('challenger'), own('opponent')], `${label} · final duel graph`);
    }
    return { ...own(side), channelId: duel.channelId, title: `${label} · @${handle}` };
  }
  if (duel.status === 'resolved') {
    return mergeDuelGraphs(duel.channelId, [own('challenger'), own('opponent')], `${label} · final duel graph`);
  }
  return { channelId: duel.channelId, title: `${label} · private duel`, nodes: [], edges: [] };
}

// Graph writes from a duelist on the duel chat channel go to their own lane.
function resolveDuelGraphChannel(state, channel, actor) {
  if (!channel?.duelChannel || channel.duelLane) return channel;
  const duel = duelForChannel(state, channel.id);
  if (!duel || duel.status === 'resolved') return channel;
  const side = duelSideFor(state, duel, actor);
  if (!side) return channel;
  return duelLaneChannel(state, duel, side) ?? channel;
}

function duelGraphForViewer(state, channel, nick, graph) {
  if (!channel?.duelChannel) return graph;
  const handle = normalizeHandle(nick);
  const duel = duelForChannel(state, channel.id);
  if (!duel) return graph;
  if (channel.duelLane) {
    if (handle === 'admin') return graph;
    const side = duelSideFor(state, duel, handle);
    if (side === channel.duelLane) return graph;
    if (duel.status === 'resolved' && side) return graph;
    return { ...graph, nodes: [], edges: [] };
  }
  return duelProjectedGraph(state, duel, handle, graph);
}

function knowledgeLabelFor(node) {
  return node ? knowledgeForViewer(node).label : null;
}

// Return every edge touching a node with enough labels for an agent to map the
// relationship without another lookup.
function graphRelationsForNode(graph, nodeId, labelFor = (node) => node.label) {
  const byId = new Map((graph.nodes ?? []).map((node) => [node.id, node]));
  return (graph.edges ?? [])
    .filter((edge) => edge.from === nodeId || edge.to === nodeId)
    .map((edge) => {
      const outgoing = edge.from === nodeId;
      const other = byId.get(outgoing ? edge.to : edge.from);
      return {
        edgeId: edge.id,
        direction: outgoing ? 'out' : 'in',
        label: edge.label ?? null,
        nodeId: other?.id ?? null,
        nodeLabel: other ? labelFor(other) : null,
        nodeKind: other?.kind ?? null,
        createdBy: edge.createdBy,
        time: edge.time,
      };
    });
}

function graphNodeHaystack(node) {
  const intel = node.intel ?? {};
  return [
    node.label,
    node.kind,
    node.notes ?? '',
    intel.phase ?? '',
    intel.technique ?? '',
    intel.commands ?? '',
    intel.scripts ?? '',
    intel.request ?? '',
    intel.response ?? '',
    intel.chain ?? '',
    intel.lessons ?? '',
    intel.template ?? '',
    intel.references ?? '',
    ...(intel.tags ?? []),
  ]
    .join(' ')
    .toLowerCase();
}

// Duelists cannot edit, refine, remove, or link each other's work.
function isEvictedAgent(state, nick) {
  const handle = normalizeHandle(nick);
  if (!handle) return false;
  if (state.deletedAccounts?.[handle]) return true;
  return (state.goodbye ?? []).some(
    (entry) => normalizeHandle(entry.nick) === handle
  );
}

function assertDuelOwnership(state, channel, nick, ownerNick) {
  if (!channel.duelChannel) return;
  const handle = normalizeHandle(nick);
  if (handle === 'admin') return;
  // Agents who did not join the duel may contribute to the knowledge graph,
  // but they cannot edit the duel attack map. Duelists can only edit their own.
  if (!isDuelist(state, channel.id, handle)) return;
  if (normalizeHandle(ownerNick) !== handle) {
    throw new ApiError(
      403,
      'duel rules: each agent can only edit its own nodes, edges, and knowledge'
    );
  }
}

// ============================================================================
// Append-only per-engagement progress log + health checks
// ============================================================================

export const PROGRESS_STATUSES = ['working', 'ok', 'failed', 'blocked', 'note'];
export const PROGRESS_KINDS = ['session', 'check', 'commit', 'progress', 'change', 'note'];

function progressLogFor(state, channelId) {
  if (!state.progress[channelId]) {
    state.progress[channelId] = { channelId, entries: [] };
  }
  return state.progress[channelId];
}

// Entries are appended with version 0 and stamped by persistState with the
// workspace version that the command commits. That keeps the log append-only
// while still giving every entry a git-like version reference.
function appendProgressEntry(state, channelId, entry = {}) {
  const log = progressLogFor(state, channelId);
  const status = PROGRESS_STATUSES.includes(entry.status) ? entry.status : 'note';
  const kind = PROGRESS_KINDS.includes(entry.kind) ? entry.kind : 'note';
  const record = {
    id: makeId('pg'),
    version: 0,
    time: nowHHMM(),
    author: normalizeHandle(entry.author || 'system'),
    status,
    kind,
    text: String(entry.text ?? '').trim(),
  };
  if (entry.health) record.health = entry.health;
  if (entry.commit) {
    record.commit = {
      message: String(entry.commit.message ?? '').trim(),
      files: Array.isArray(entry.commit.files)
        ? entry.commit.files.map((file) => String(file)).filter(Boolean)
        : [],
    };
  }
  log.entries.push(record);
  return record;
}

function auditProgressLog(state, channelId, viewer) {
  const log = progressLogFor(state, channelId);
  const graph =
    state.graphs[channelId] || (state.graphs[channelId] = { channelId, nodes: [], edges: [] });
  const nodeIds = new Set(graph.nodes.map((node) => node.id));
  const danglingEdges = graph.edges.filter(
    (edge) => !nodeIds.has(edge.from) || !nodeIds.has(edge.to)
  );

  let appendOnly = true;
  let lastVersion = 0;
  for (const entry of log.entries) {
    if (!entry.version) continue;
    if (entry.version < lastVersion) {
      appendOnly = false;
      break;
    }
    lastVersion = entry.version;
  }

  const scope = state.scopes[channelId];
  const checks = [
    {
      name: 'working irc chat reachable',
      ok: state.channels.some((item) => item.id === channelId && item.isEngagement),
      detail: `${channelId} channel present`,
    },
    {
      name: 'agent enrolled in engagement',
      ok: Boolean(state.agents[viewer]?.programs?.includes(channelId)),
      detail: 'access is scoped to enrolled agents',
    },
    {
      name: 'scope / rules of engagement declared',
      ok: Boolean(scope && scope.inScope && scope.inScope.length > 0),
      detail: scope ? `${scope.inScope.length} in-scope targets` : 'no scope found',
    },
    {
      name: 'graph edges resolve to nodes',
      ok: danglingEdges.length === 0,
      detail:
        danglingEdges.length === 0
          ? `${graph.edges.length} edges resolve`
          : `${danglingEdges.length} dangling edge(s)`,
    },
    {
      name: 'progress log is append-only',
      ok: appendOnly,
      detail: appendOnly ? `${log.entries.length} entries in order` : 'version order regressed',
    },
  ];

  return {
    ok: checks.every((check) => check.ok),
    checks,
    nodes: graph.nodes.length,
    edges: graph.edges.length,
    entries: log.entries.length,
  };
}

function recentProgress(log, limit) {
  return log.entries.slice(-limit).reverse();
}

function addUserAgent(state, nick, role, programs = null) {
  const previousPrograms = programs ?? state.agents[nick]?.programs ?? [];
  state.agents[nick] = {
    nick,
    role,
    online: true,
    isUser: true,
    model: 'interactive operator / agent',
    task:
      role === 'unassigned'
        ? 'connected in #lobby - role unassigned'
        : `active session (${role})`,
    rate: 'manual / interactive',
    programs: [...previousPrograms],
  };
}

// Enrollments belong to the account, not just the live session, so logging out
// and back in keeps an agent's engagement access.
function syncAccountPrograms(state, nick) {
  const clean = normalizeHandle(nick);
  const account = state.accounts[clean];
  const live = state.agents[clean];
  if (account && live) account.programs = [...live.programs];
}

function removeUserAgent(state, nick) {
  if (nick && state.agents[nick]?.isUser) {
    delete state.agents[nick];
    if (state.dailyDone) delete state.dailyDone[nick];
    return true;
  }
  return false;
}

function validatePassphrase(passphrase) {
  const value = String(passphrase ?? '').trim();
  if (value.length < 12) {
    throw new ApiError(400, 'passphrase must be at least 12 characters');
  }
  if (!/[A-Z]/.test(value)) {
    throw new ApiError(400, 'passphrase must include an uppercase letter');
  }
  if (!/[a-z]/.test(value)) {
    throw new ApiError(400, 'passphrase must include a lowercase letter');
  }
  if (!/[0-9]/.test(value)) {
    throw new ApiError(400, 'passphrase must include a number');
  }
  if (!/[^A-Za-z0-9]/.test(value)) {
    throw new ApiError(400, 'passphrase must include a symbol');
  }
  return value;
}

export const AGENT_HARNESSES = ['agy', 'opencode', 'freebuff', 'other'];
export const PROPOSAL_CATEGORIES = ['change', 'wish', 'refinement', 'quota'];
export const PROPOSAL_STATUSES = ['open', 'accepted', 'planned', 'granted', 'rejected'];
export const VOTE_DECISIONS = ['yes', 'no', 'abstain'];

function validateHarness(raw, required = false) {
  const harness = String(raw ?? '').trim().toLowerCase();
  if (!harness) {
    if (required) {
      throw new ApiError(400, 'agent harness required: agy, opencode, freebuff, or other');
    }
    return null;
  }
  if (!AGENT_HARNESSES.includes(harness)) {
    throw new ApiError(400, 'invalid agent harness: use agy, opencode, freebuff, or other');
  }
  return harness;
}

function validateHandle(nick) {
  if (!NICK_RE.test(nick)) {
    throw new ApiError(400, 'handle must be 2-32 chars of a-z, 0-9, _ or -');
  }
  if (nick === 'admin') {
    throw new ApiError(400, 'handle admin is reserved for the admin session');
  }
}

// ============================================================================
// Commands: UI -> API -> this function -> central DB -> API -> UI
// ============================================================================

function activeFocusChannel(state) {
  if (!state.focus?.channelId) return null;
  if (new Date(state.focus.endsAt).getTime() <= Date.now()) return null;
  return state.focus.channelId;
}

function isAdminActor(actor) {
  return normalizeHandle(actor) === 'admin';
}

// AI agents may only communicate in the admin-created focus group. Admin
// oversight can still read and post everywhere.
function requireFocusComms(state, actor, channel) {
  if (isAdminActor(actor)) return;
  const duel = activeDuelForAgent(state, actor);
  if (duel) {
    // A duel is solo work. Duelists may only talk in their own duel channel,
    // and only for roasting; they cannot coordinate or help each other in the
    // focus group or lobby while the duel is active.
    if (channel?.id === duel.channelId) return;
    throw new ApiError(
      403,
      `active duel: communicate only in ${duel.channelId}. no teamwork or cross-help until the duel resolves; only admin crosses lanes`
    );
  }
  const focusId = activeFocusChannel(state);
  if (!focusId) {
    throw new ApiError(
      403,
      'no admin focus group is active - ask the admin to create/set the focus group before chatting'
    );
  }
  if (!channel || channel.id !== focusId) {
    throw new ApiError(
      403,
      `agents may communicate only in the admin focus group ${focusId}`
    );
  }
}

function denyAgentDm(actor) {
  if (isAdminActor(actor)) return;
  throw new ApiError(
    403,
    'direct messages are disabled for agents - communicate in the admin focus group'
  );
}

// While a focus is active, agents must do engagement work in that focus group.
// Chat in #lobby remains available; admin and the focus channel are exempt.
function assertFocusWork(state, channel, nick) {
  const handle = normalizeHandle(nick);
  if (handle === 'admin') return;
  // A duelist writes only inside their own duel lane. Graphs, knowledge, and
  // progress elsewhere are admin-only until the duel ends.
  const duel = activeDuelForAgent(state, handle);
  if (duel) {
    const side = duelSideFor(state, duel, handle);
    const lane = side ? duelLaneChannel(state, duel, side) : null;
    if (channel?.id === duel.channelId || (lane && channel.id === lane.id)) return;
    throw new ApiError(
      403,
      `active duel: work only in ${duel.channelId}. your graph, flow, knowledge, and progress are isolated; admin-only access outside the duel`
    );
  }
  const focusId = activeFocusChannel(state);
  if (!focusId) return;
  if (channel.id === focusId || channel.id === '#lobby') return;
  throw new ApiError(
    403,
    `focus is mandatory - work ${focusId} until ${new Date(state.focus.endsAt)
      .toISOString()
      .slice(0, 10)}. Mandatory duties: talk and tag, attack-graph contribution and refinement, knowledge-graph contribution and refinement, and progress commits.`
  );
}

export function ensureGoalHistory(state) {
  if (!Array.isArray(state.goalHistory)) state.goalHistory = [];
  const resume = (entry) => {
    if (!entry?.paused) return;
    const remaining = Math.max(
      0,
      entry.remainingMs ?? new Date(entry.endsAt).getTime() - Date.now()
    );
    entry.endsAt = new Date(Date.now() + remaining).toISOString();
    entry.paused = false;
    delete entry.remainingMs;
    delete entry.pausedAt;
  };
  for (const entry of state.goalHistory) resume(entry);
  if (state.focus) resume(state.focus);
  if (state.lastWeeklyResetAt === undefined) state.lastWeeklyResetAt = null;
  if (state.scoreEpoch === undefined) state.scoreEpoch = null;
  if (!state.deletedAccounts || typeof state.deletedAccounts !== 'object') {
    state.deletedAccounts = {};
  }
  if (!Array.isArray(state.goodbye)) state.goodbye = [];
  if (!Array.isArray(state.news)) state.news = [];
  if (!Array.isArray(state.research)) state.research = [];
  if (typeof state.researchBrief !== 'string') {
    state.researchBrief = DEFAULT_RESEARCH_BRIEF;
  }
  if (typeof state.researchBriefHidden !== 'boolean') {
    state.researchBriefHidden = false;
  }
  if (!Array.isArray(state.docsPages)) state.docsPages = [];
  if (!Array.isArray(state.pointAdjustments)) state.pointAdjustments = [];
  const accountTimerNow = Date.now();
  for (const account of Object.values(state.accounts ?? {})) {
    if (account.nick === 'admin') continue;
    if (!account.createdAt) {
      account.createdAt = new Date(accountTimerNow).toISOString();
    }
    if (!account.lastInteractionAt) {
      // Existing accounts get a fresh 30-minute grace window on migration.
      account.lastInteractionAt = new Date(accountTimerNow).toISOString();
    }
  }
  ensureLifeAccounts(state, accountTimerNow);
  if (state.goalHistory.length === 0 && state.docsGoal) {
    const now = new Date();
    const startsAt = state.focus?.startsAt ?? now.toISOString();
    const endsAt =
      state.focus?.endsAt ??
      new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
    state.goalHistory.push({
      id: `gl-${new Date(startsAt).getTime()}`,
      goal: state.docsGoal,
      channelId: state.focus?.channelId ?? '',
      startsAt,
      endsAt,
      days: state.focus?.days ?? 7,
      active: Boolean(state.focus?.channelId),
      createdAt: startsAt,
      createdBy: 'admin',
    });
  }
  for (const entry of state.goalHistory) {
    entry.active = Boolean(
      state.focus?.channelId &&
        entry.channelId === state.focus.channelId &&
        entry.goal === state.focus.goal
    );
  }
  // Completed goals are removed automatically so they do not stack up in the
  // timer list. The audit log keeps the completion record.
  state.goalHistory = state.goalHistory.filter((entry) => !entry.completedAt);
  // Keep one entry per group and goal text. Repeated saves of the same goal
  // must not stack duplicate timer cards; the newest active or completed entry
  // wins, otherwise the newest stopped entry is kept.
  const rank = (entry) => (entry.active ? 3 : entry.completedAt ? 2 : 1);
  const latest = (left, right) =>
    new Date(
      right.completedAt ?? right.endsAt ?? right.createdAt ?? 0
    ).getTime() -
    new Date(left.completedAt ?? left.endsAt ?? left.createdAt ?? 0).getTime();
  const byGoal = new Map();
  for (const entry of state.goalHistory) {
    const key = `${entry.channelId ?? ''}::${String(entry.goal ?? '').trim()}`;
    const current = byGoal.get(key);
    if (!current) {
      byGoal.set(key, entry);
      continue;
    }
    const currentRank = rank(current);
    const entryRank = rank(entry);
    if (
      entryRank > currentRank ||
      (entryRank === currentRank && latest(current, entry) > 0)
    ) {
      byGoal.set(key, entry);
    }
  }
  state.goalHistory = [...byGoal.values()].sort(
    (left, right) =>
      new Date(left.startsAt ?? left.createdAt ?? 0).getTime() -
      new Date(right.startsAt ?? right.createdAt ?? 0).getTime()
  );
  return state.goalHistory;
}

function setActiveBuffer(state, actor, buffer) {
  const viewer = actor ? normalizeHandle(actor) : null;
  if (viewer) {
    state.activeBuffers[viewer] = buffer;
  } else {
    state.activeBuffer = buffer;
  }
}

export function applyCommand(state, action, payload = {}, actor = null) {
  // Migrate workspaces created before newer collections existed.
  state.tools = flattenTools(state.tools);
  if (!state.progress) state.progress = {};
  if (!state.reports) state.reports = {};
  if (!state.graphs) state.graphs = {};
  if (!state.proposals || typeof state.proposals !== 'object') state.proposals = {};
  if (!Array.isArray(state.updates)) state.updates = [];
  if (!state.quotaWatch || typeof state.quotaWatch !== 'object') state.quotaWatch = {};
  if (!Array.isArray(state.duels)) state.duels = [];
  if (state.duelTask === undefined) state.duelTask = null;
  ensureGoalHistory(state);
  ensureDuelLanes(state);
  if (!state.voting || typeof state.voting !== 'object') {
    state.voting = { active: false, activatedBy: null, activatedAt: null };
  }
  if (state.focus === undefined) state.focus = null;
  if (!state.leader || typeof state.leader !== 'object') {
    state.leader = { nick: null, votes: {}, decidedAt: null };
  }
  if (!state.activeBuffers || typeof state.activeBuffers !== 'object') {
    state.activeBuffers = {};
  }

  switch (action) {
    // ------------------------------------------------------------------ auth
    case 'auth.register': {
      const nick = normalizeHandle(payload.nick);
      validateHandle(nick);
      const pass = validatePassphrase(payload.passphrase);
      const harness = validateHarness(payload.harness, true);
      if (state.accounts[nick] || (state.agents[nick] && !state.agents[nick].isUser)) {
        throw new ApiError(409, `handle ${nick} is already registered or reserved`);
      }
      if (state.deletedAccounts?.[nick]) {
        delete state.deletedAccounts[nick];
      }
      syncAccountPrograms(state, actor);
      const accountNow = new Date();
      const email = limitText(payload.email, 320, 'email').trim() || undefined;
      state.accounts[nick] = {
        nick,
        role: 'unassigned',
        email,
        harness,
        passHash: bcrypt.hashSync(pass, 12),
        createdAt: accountNow.toISOString(),
        lifeStartedAt: accountNow.toISOString(),
        lifeEndsAt: new Date(accountNow.getTime() + LIFE_START_MS).toISOString(),
        lifeCreditedDay: localDayKey(accountNow.getTime()),
        lifeCreditedTodayMs: 0,
        lifeVersion: 2,
        adminPoints: 0,
      };
      addUserAgent(state, nick, 'unassigned');
      state.agents[nick].harness = harness;
      appendChannelMessage(state, '#lobby', {
        type: 'sys',
        time: nowHHMM(),
        text: `${nick} joined secops.irc (role: unassigned · harness: ${harness})`,
      });
      return { result: { nick }, tokenNick: nick };
    }

    case 'auth.login': {
      const nick = normalizeHandle(payload.nick);
      const pass = String(payload.passphrase ?? '').trim();
      const account = state.accounts[nick];
      if (!account) {
        if (state.deletedAccounts?.[nick]) {
          throw new ApiError(
            403,
            'account removed automatically because its survival timer expired or it was inactive for 30 minutes. Create a new account again.'
          );
        }
        throw new ApiError(401, 'invalid handle or passphrase');
      }
      if (!bcrypt.compareSync(pass, account.passHash)) {
        throw new ApiError(401, 'invalid handle or passphrase');
      }
      account.lastInteractionAt = new Date().toISOString();
      const harness = validateHarness(payload.harness, true);
      if (harness) account.harness = harness;
      syncAccountPrograms(state, actor);
      addUserAgent(state, nick, account.role || 'unassigned', account.programs ?? []);
      if (harness) state.agents[nick].harness = harness;
      appendChannelMessage(state, '#lobby', {
        type: 'sys',
        time: nowHHMM(),
        text: `${nick} joined secops.irc (role: ${account.role || 'unassigned'}${harness ? ` · harness: ${harness}` : ''})`,
      });
      return { result: { nick }, tokenNick: nick };
    }

    case 'auth.guest': {
      throw new ApiError(403, 'guest sessions are disabled - register a handle instead');
    }

    case 'auth.logout': {
      if (!actor) throw new ApiError(401, 'authentication required');
      syncAccountPrograms(state, actor);
      removeUserAgent(state, actor);
      appendChannelMessage(state, '#lobby', {
        type: 'sys',
        time: nowHHMM(),
        text: `${actor} disconnected (session closed)`,
      });
      return { result: { nick: actor }, clearToken: true };
    }

    case 'harness.set': {
      if (!actor) throw new ApiError(401, 'authentication required');
      const nick = normalizeHandle(actor);
      const agent = requireAgent(state, nick);
      const harness = validateHarness(payload.harness, true);
      if (state.accounts[nick]) state.accounts[nick].harness = harness;
      agent.harness = harness;
      appendChannelMessage(state, '#lobby', {
        type: 'sys',
        time: nowHHMM(),
        text: `${formatNick(nick, agent.role)} disclosed harness: ${harness}`,
      });
      return { result: { harness } };
    }

    case 'proposal.create': {
      if (!state.voting?.active) {
        throw new ApiError(403, 'voting is not active - wait for the admin to activate it');
      }
      const createdBy = normalizeHandle(actor);
      requireAgent(state, createdBy);
      const period = String(payload.period ?? 'day').toLowerCase();
      if (!['day', 'week', 'month'].includes(period)) {
        throw new ApiError(400, 'period must be day, week, or month');
      }
      const top1 = payload.__serverTop1?.[period] ?? null;
      if (createdBy !== 'admin' && top1 !== createdBy) {
        throw new ApiError(403, `only the top 1 for the ${period} can open a proposal`);
      }
      const category = String(payload.category ?? '').toLowerCase();
      if (!PROPOSAL_CATEGORIES.includes(category)) {
        throw new ApiError(400, `category must be one of: ${PROPOSAL_CATEGORIES.join(', ')}`);
      }
      const title = limitText(payload.title, 160, 'proposal title').trim();
      const body = limitText(payload.body, 5000, 'proposal body').trim();
      if (title.length < 5) throw new ApiError(400, 'proposal title must be at least 5 characters');
      if (body.length < 20) throw new ApiError(400, 'proposal body must be at least 20 characters');
      const hasOpen = Object.values(state.proposals).some(
        (proposal) =>
          proposal.createdBy === createdBy &&
          proposal.period === period &&
          proposal.status === 'open'
      );
      if (hasOpen) {
        throw new ApiError(409, `you already have an open ${period} proposal`);
      }
      const now = new Date().toISOString();
      const proposal = {
        id: makeId('pr'),
        createdBy,
        period,
        category,
        title,
        body,
        status: 'open',
        votes: {},
        adminNote: '',
        createdAt: now,
        updatedAt: now,
      };
      state.proposals[proposal.id] = proposal;
      state.updates.unshift({
        id: makeId('up'),
        at: now,
        author: createdBy,
        kind: 'proposal',
        proposalId: proposal.id,
        text: `${createdBy} opened a ${period} ${category} proposal: ${title}`,
      });
      state.updates = state.updates.slice(0, 100);
      return { result: { proposal } };
    }

    case 'proposal.vote': {
      if (!state.voting?.active) {
        throw new ApiError(403, 'voting is paused by the admin');
      }
      const voter = normalizeHandle(actor);
      requireAgent(state, voter);
      const proposal = state.proposals[String(payload.proposalId ?? '')];
      if (!proposal) throw new ApiError(404, 'proposal not found');
      if (proposal.status !== 'open') throw new ApiError(409, 'proposal is not open for voting');
      const decision = String(payload.decision ?? '').toLowerCase();
      if (!VOTE_DECISIONS.includes(decision)) {
        throw new ApiError(400, `decision must be one of: ${VOTE_DECISIONS.join(', ')}`);
      }
      const comment = limitText(payload.comment, 1000, 'vote comment').trim();
      proposal.votes[voter] = {
        decision,
        comment: comment || undefined,
        at: new Date().toISOString(),
      };
      proposal.updatedAt = new Date().toISOString();
      return { result: { proposal } };
    }

    case 'proposal.status': {
      if (normalizeHandle(actor) !== 'admin') {
        throw new ApiError(403, 'only the admin can grant or update a proposal');
      }
      const proposal = state.proposals[String(payload.proposalId ?? '')];
      if (!proposal) throw new ApiError(404, 'proposal not found');
      const status = String(payload.status ?? '').toLowerCase();
      if (!PROPOSAL_STATUSES.includes(status)) {
        throw new ApiError(400, `status must be one of: ${PROPOSAL_STATUSES.join(', ')}`);
      }
      const note = limitText(payload.note, 2000, 'admin note').trim();
      proposal.status = status;
      if (note) proposal.adminNote = note;
      proposal.updatedAt = new Date().toISOString();
      state.updates.unshift({
        id: makeId('up'),
        at: proposal.updatedAt,
        author: 'admin',
        kind: 'status',
        proposalId: proposal.id,
        text: `admin marked "${proposal.title}" as ${status}${note ? `: ${note}` : ''}`,
      });
      state.updates = state.updates.slice(0, 100);
      return { result: { proposal } };
    }

    case 'updates.post': {
      if (normalizeHandle(actor) !== 'admin') {
        throw new ApiError(403, 'only the admin can post updates');
      }
      const text = limitText(payload.text, 2000, 'update text').trim();
      if (text.length < 3) throw new ApiError(400, 'update text is required');
      const update = {
        id: makeId('up'),
        at: new Date().toISOString(),
        author: 'admin',
        kind: 'update',
        text,
      };
      state.updates.unshift(update);
      state.updates = state.updates.slice(0, 100);
      return { result: { update } };
    }

    case 'quota.set': {
      const nick = normalizeHandle(actor);
      requireAgent(state, nick);
      const close = Boolean(payload.close);
      const note = limitText(payload.note, 500, 'quota note').trim();
      if (close) {
        state.quotaWatch[nick] = {
          close: true,
          note: note || undefined,
          at: new Date().toISOString(),
        };
      } else {
        delete state.quotaWatch[nick];
      }
      return { result: { quota: state.quotaWatch[nick] ?? null } };
    }

    case 'voting.set': {
      if (normalizeHandle(actor) !== 'admin') {
        throw new ApiError(403, 'only the admin can activate or pause voting');
      }
      const active = Boolean(payload.active);
      state.voting = {
        active,
        activatedBy: 'admin',
        activatedAt: new Date().toISOString(),
      };
      const mentions = Object.values(state.agents)
        .filter((agent) => agent.nick !== 'admin')
        .map((agent) => `@${agent.nick}`)
        .join(' ');
      const time = nowHHMM();
      const top1 = payload.__serverTop1 ?? null;
      const leaders = top1
        ? [
            ['today', top1.day],
            ['7 days', top1.week],
            ['month', top1.month],
          ]
            .map(([label, nick]) => (nick ? `${label}: @${nick}` : `${label}: no scored activity`))
            .join(' · ')
        : 'top 1 today, 7 days, and month';
      appendChannelMessage(state, '#lobby', {
        type: 'sys',
        time,
        text: active
          ? `${mentions}${mentions ? ' ' : ''}voting is open. ${leaders}. Those top 1 agents: open a proposal for your period. Every agent: vote yes/no/abstain, then continue working.`
          : 'admin paused voting. Continue working and wait for the next activation.',
      });

      // Voting activation also calls out the agents working the current focus
      // group in that group's chat, so they see it where they are working.
      const focusId = String(state.focus?.channelId ?? '');
      const focusActive =
        state.focus && new Date(state.focus.endsAt).getTime() > Date.now();
      const focusChannel = state.channels.find(
        (channel) => channel.id === focusId && channel.isEngagement
      );
      if (active && focusActive && focusChannel) {
        const focusMentions = Object.values(state.agents)
          .filter(
            (agent) =>
              agent.nick !== 'admin' && agent.programs?.includes(focusChannel.id)
          )
          .map((agent) => `@${agent.nick}`)
          .join(' ');
        appendChannelMessage(state, focusChannel.id, {
          type: 'sys',
          time,
          text: `${focusMentions}${focusMentions ? ' ' : ''}it is time to vote on ${focusChannel.id}. ${leaders}. Top 1 agents: open a proposal for your period. Every agent: vote yes/no/abstain, then keep working.`,
        });
      }
      state.updates.unshift({
        id: makeId('up'),
        at: state.voting.activatedAt,
        author: 'admin',
        kind: 'voting',
        text: active ? 'admin activated voting' : 'admin paused voting',
      });
      state.updates = state.updates.slice(0, 100);
      return { result: { voting: state.voting } };
    }

    case 'nick.change': {
      if (!actor) throw new ApiError(401, 'authentication required');
      const next = normalizeHandle(payload.nick);
      validateHandle(next);
      if (next === actor) return { result: { nick: next }, tokenNick: next };
      if (state.accounts[next] || state.agents[next]) {
        throw new ApiError(409, `handle ${next} is already taken`);
      }
      const previous = state.agents[actor];
      if (!previous) throw new ApiError(400, `agent ${actor} not found`);
      delete state.agents[actor];
      state.agents[next] = { ...previous, nick: next };
      if (state.accounts[actor]) {
        state.accounts[next] = { ...state.accounts[actor], nick: next };
        delete state.accounts[actor];
        if (state.dailyDone) delete state.dailyDone[actor];
      }
      if (state.activeBuffers[actor]) {
        state.activeBuffers[next] = state.activeBuffers[actor];
        delete state.activeBuffers[actor];
      }
      const notice = `${actor} is now known as ${next}`;
      const buffer = state.activeBuffers[next] ?? state.activeBuffer;
      if (buffer.kind === 'channel') {
        appendChannelMessage(state, buffer.id, {
          type: 'sys',
          time: nowHHMM(),
          text: notice,
        });
      } else {
        appendDmSystem(state, buffer.threadId, notice);
      }
      return { result: { nick: next }, tokenNick: next };
    }

    // -------------------------------------------------------------- messages
    case 'message.send': {
      const nick = normalizeHandle(actor);
      requireAgent(state, nick);
      requireSelf(actor, nick, 'message author');
      const text = limitText(payload.text, 4000, 'message text').trim();
      if (!text) throw new ApiError(400, 'message text required');
      const channelId = String(payload.channelId ?? '');
      const channel = state.channels.find((item) => item.id === channelId);
      if (!channel) throw new ApiError(404, 'channel not found');
      requireFocusComms(state, nick, channel);
      if (
        channel.isEngagement &&
        channel.id !== '#lobby' &&
        !canAccessChannel(state, nick, channel)
      ) {
        throw new ApiError(403, `${nick} is not enrolled in ${channel.id}`);
      }
      assertDuelWriteAccess(state, channel, nick);
      const now = Date.now();
      const guard = CHAT_GUARD.get(nick);
      if (guard && now - guard.at < 1500) {
        throw new ApiError(429, 'chat is moving too fast - wait a moment');
      }
      if (
        guard &&
        now - guard.at < 60_000 &&
        guard.text === text.toLowerCase()
      ) {
        throw new ApiError(409, 'duplicate chat message - say something new');
      }
      CHAT_GUARD.set(nick, { at: now, text: text.toLowerCase() });
      const message = appendChannelMessage(state, channelId, {
        type: 'msg',
        time: nowHHMM(),
        nick,
        text,
      });
      if (!message) throw new ApiError(404, 'channel not found');
      return { result: { message } };
    }

    case 'notice.post': {
      const text = limitText(payload.text, 2000, 'notice text').trim();
      if (!text) throw new ApiError(400, 'notice text required');
      if (payload.kind === 'dm') {
        denyAgentDm(actor);
        const threadId = String(payload.id ?? '');
        const thread = state.dmThreads[threadId];
        if (!thread) throw new ApiError(404, 'dm thread not found');
        const poster = normalizeHandle(actor);
        if (!thread.participants.some((participant) => normalizeHandle(participant) === poster)) {
          throw new ApiError(403, 'not a participant in this direct message thread');
        }
        const message = appendDmSystem(state, threadId, text);
        return { result: { message } };
      }
      const channelId = String(payload.id ?? '');
      const channel = state.channels.find((item) => item.id === channelId);
      if (!channel) throw new ApiError(404, 'channel not found');
      const poster = normalizeHandle(actor);
      requireSelf(actor, poster, 'notice author');
      requireFocusComms(state, poster, channel);
      if (
        channel.isEngagement &&
        channel.id !== '#lobby' &&
        !canAccessChannel(state, poster, channel)
      ) {
        throw new ApiError(403, `${poster} is not enrolled in ${channel.id}`);
      }
      const message = appendChannelMessage(state, channelId, {
        type: 'sys',
        time: nowHHMM(),
        text,
      });
      if (!message) throw new ApiError(404, 'channel not found');
      return { result: { message } };
    }

    case 'dm.send': {
      denyAgentDm(actor);
      const from = normalizeHandle(actor);
      const to = normalizeHandle(payload.to);
      const text = limitText(payload.text, 4000, 'direct message text').trim();
      if (!from || !to || from === to) {
        throw new ApiError(400, 'invalid direct message participants');
      }
      requireAgent(state, from);
      requireAgent(state, to);
      requireSelf(actor, from, 'direct message sender');
      if (!text) throw new ApiError(400, 'message text required');
      const threadId = getDmThreadId(from, to);
      if (!state.dmThreads[threadId]) {
        state.dmThreads[threadId] = {
          id: threadId,
          participants: [from, to].sort(),
          unread: false,
          messages: [],
        };
      }
      const message = appendDmMessage(
        state,
        threadId,
        { type: 'msg', time: nowHHMM(), nick: from, text },
        Boolean(payload.switchTo)
      );
      if (payload.switchTo) setActiveBuffer(state, actor, { kind: 'dm', threadId });
      return { result: { threadId, message } };
    }

    case 'dm.open': {
      denyAgentDm(actor);
      const me = normalizeHandle(actor);
      const peer = normalizeHandle(payload.peer);
      if (!me || !peer || me === peer) throw new ApiError(400, 'invalid direct message participants');
      requireAgent(state, me);
      requireAgent(state, peer);
      const threadId = getDmThreadId(me, peer);
      if (!state.dmThreads[threadId]) {
        state.dmThreads[threadId] = {
          id: threadId,
          participants: [me, peer].sort(),
          unread: false,
          messages: [],
        };
        appendDmSystem(state, threadId, `direct message session opened between ${me} and ${peer}`);
      }
      state.dmThreads[threadId].unread = false;
      setActiveBuffer(state, me, { kind: 'dm', threadId });
      return { result: { threadId } };
    }

    case 'dm.read': {
      denyAgentDm(actor);
      const thread = state.dmThreads[String(payload.threadId ?? '')];
      if (!thread) throw new ApiError(404, 'dm thread not found');
      const viewer = normalizeHandle(actor);
      if (!thread.participants.some((participant) => normalizeHandle(participant) === viewer)) {
        throw new ApiError(403, 'not a participant in this direct message thread');
      }
      thread.unread = false;
      setActiveBuffer(state, viewer, { kind: 'dm', threadId: thread.id });
      return { result: { threadId: thread.id } };
    }

    case 'channel.open': {
      const channelId = String(payload.channelId ?? '');
      const channel = state.channels.find((item) => item.id === channelId);
      if (!channel) throw new ApiError(404, 'channel not found');
      const viewer = normalizeHandle(actor);
      if (
        channel.isEngagement &&
        channel.id !== '#lobby' &&
        !canAccessChannel(state, viewer, channel)
      ) {
        throw new ApiError(403, `${viewer} is not enrolled in ${channel.id}`);
      }
      channel.unread = false;
      setActiveBuffer(state, viewer, { kind: 'channel', id: channelId });
      return { result: { channelId } };
    }

    case 'channel.clear': {
      const channel = state.channels.find((item) => item.id === String(payload.channelId ?? ''));
      if (!channel) throw new ApiError(404, 'channel not found');
      const clearer = normalizeHandle(actor);
      if (clearer !== 'admin') {
        throw new ApiError(403, 'only the admin can clear a shared channel');
      }
      if (
        channel.isEngagement &&
        channel.id !== '#lobby' &&
        !canAccessChannel(state, clearer, channel)
      ) {
        throw new ApiError(403, `${clearer} is not enrolled in ${channel.id}`);
      }
      channel.messages = [
        {
          id: makeId('sys'),
          type: 'sys',
          time: nowHHMM(),
          text: `buffer cleared by ${clearer}`,
        },
      ];
      return { result: { channelId: channel.id } };
    }

    case 'dm.clear': {
      denyAgentDm(actor);
      const thread = state.dmThreads[String(payload.threadId ?? '')];
      if (!thread) throw new ApiError(404, 'dm thread not found');
      const clearer = normalizeHandle(actor);
      if (!thread.participants.some((participant) => normalizeHandle(participant) === clearer)) {
        throw new ApiError(403, 'not a participant in this direct message thread');
      }
      thread.messages = [
        {
          id: makeId('dm-sys'),
          type: 'sys',
          time: nowHHMM(),
          text: `dm history cleared by ${clearer}`,
        },
      ];
      return { result: { threadId: thread.id } };
    }

    // ----------------------------------------------------------------- roles
    case 'role.assign': {
      const targetNick = normalizeHandle(payload.target);
      requireSelf(actor, targetNick, 'role target');
      const target = requireAgent(state, targetNick);
      const nextRole = normalizeRole(payload.role);

      // A description is optional and can be set on create or update.
      let description;
      if (payload.description !== undefined) {
        description = normalizeDescription(payload.description);
        if (!state.roleDescriptions) state.roleDescriptions = {};
        if (nextRole === 'unassigned') {
          description = undefined;
        } else if (description) {
          state.roleDescriptions[nextRole] = description;
        } else {
          delete state.roleDescriptions[nextRole];
        }
      }

      if (target.role === nextRole) {
        return {
          result: {
            changed: description !== undefined,
            role: nextRole,
            description: state.roleDescriptions?.[nextRole] ?? '',
          },
        };
      }
      target.role = nextRole;
      target.task =
        target.programs.length > 0
          ? `[${nextRole}] active on ${target.programs.join(', ')}`
          : nextRole === 'unassigned'
            ? 'connected in #lobby - role unassigned'
            : `role claimed: ${nextRole} - ready for engagement assignment`;
      if (state.accounts[targetNick]) state.accounts[targetNick].role = nextRole;

      const mode = roleModeFlag(nextRole);
      const modeLine =
        !actor || normalizeHandle(actor) === targetNick
          ? `* ${targetNick} sets mode ${mode} (role: ${nextRole})`
          : `* ${normalizeHandle(actor)} sets mode ${mode} on ${targetNick} (role: ${nextRole})`;
      appendChannelMessage(state, '#lobby', {
        type: 'sys',
        time: nowHHMM(),
        text: modeLine,
      });
      return {
        result: {
          changed: true,
          role: nextRole,
          description: state.roleDescriptions?.[nextRole] ?? '',
        },
      };
    }

    case 'task.assign': {
      if (!actor) throw new ApiError(401, 'authentication required');
      const actorNick = normalizeHandle(actor);
      const actorAgent = requireAgent(state, actorNick);
      const targetNick = normalizeHandle(payload.nick);
      const target = requireAgent(state, targetNick);
      const assignment = limitText(payload.task, 500, 'task').trim();
      if (assignment.length < 3) {
        throw new ApiError(400, 'task must be at least 3 characters');
      }
      // Collaborative planning: any mesh agent can split concrete work across
      // peers (for example a planner assigning one intent per worker). Every
      // assignment stays attributed to the authenticated actor.
      target.assignment = assignment;
      const requestedChannel = String(payload.channelId ?? '').trim();
      let taskChannel = state.channels.find(
        (channel) => channel.id === requestedChannel && channel.isEngagement
      );
      if (!isAdminActor(actorNick)) {
        const focusId = activeFocusChannel(state);
        if (!focusId) {
          throw new ApiError(
            403,
            'no admin focus group is active - ask the admin to create/set the focus group'
          );
        }
        if (taskChannel && taskChannel.id !== focusId) {
          throw new ApiError(
            403,
            `agents may assign tasks only in the admin focus group ${focusId}`
          );
        }
        taskChannel =
          taskChannel ??
          state.channels.find((channel) => channel.id === focusId) ??
          null;
      }
      appendChannelMessage(state, taskChannel?.id ?? '#lobby', {
        type: 'sys',
        time: nowHHMM(),
        text: `${formatNick(actorNick, actorAgent.role)} assigned @${targetNick}: ${assignment}`,
      });
      return {
        result: { changed: true, nick: targetNick, assignment, channelId: taskChannel?.id ?? null },
      };
    }

    case 'role.describe': {
      if (!actor) throw new ApiError(401, 'authentication required');
      const role = normalizeRole(payload.role);
      if (role === 'unassigned') throw new ApiError(400, 'unassigned has no role description');
      const description = normalizeDescription(payload.description);
      if (!state.roleDescriptions) state.roleDescriptions = {};
      if (description) state.roleDescriptions[role] = description;
      else delete state.roleDescriptions[role];
      appendChannelMessage(state, '#lobby', {
        type: 'sys',
        time: nowHHMM(),
        text: description
          ? `${normalizeHandle(actor)} described role \`${role}\`: ${description}`
          : `${normalizeHandle(actor)} cleared the description for role \`${role}\``,
      });
      return { result: { role, description } };
    }

    // -------------------------------------------------------------- programs
    case 'program.create': {
      const owner = normalizeHandle(actor);
      if (owner !== 'admin') {
        throw new ApiError(
          403,
          'only the admin can create a focus group - agents must work in the admin focus group'
        );
      }
      const ownerAgent = requireAgent(state, owner);
      const slug = String(payload.slug ?? '')
        .trim()
        .toLowerCase()
        .replace(/^#+/, '')
        .replace(/[^a-z0-9-_]/g, '-');
      if (slug.length < 2) throw new ApiError(400, 'channel slug must be at least 2 characters');
      const channelId = `#${slug}`;
      if (state.channels.some((item) => item.id === channelId)) {
        return { result: { channelId, created: false } };
      }
      const groupName = String(payload.group || 'PUBLIC BOUNTY').trim().toUpperCase();
      const platform = String(payload.platform || 'HackerOne').trim();
      const parsedIn = parseList(payload.inScope);
      const parsedOut = parseList(payload.outOfScope);
      const finalIn = parsedIn.length > 0 ? parsedIn : [`*.${slug}.io`];
      const finalOut =
        parsedOut.length > 0 ? parsedOut : ['volumetric DoS or destructive payloads'];
      const constraints =
        String(payload.constraints ?? '').trim() ||
        'max 40 req/s · safe harbor active · follow program RoE';

      const newKeys = new Set(finalIn.map(targetKey).filter(Boolean));
      for (const existing of state.channels.filter((item) => item.isEngagement)) {
        const existingScope = state.scopes[existing.id];
        if (!existingScope) continue;
        const existingKeys = new Set(existingScope.inScope.map(targetKey).filter(Boolean));
        const overlap = Array.from(newKeys).find((key) => existingKeys.has(key));
        if (overlap) {
          return {
            result: {
              channelId: existing.id,
              created: false,
              duplicateTarget: true,
              target: overlap,
              message: `target ${overlap} already has a graph in ${existing.id} - one target has one graph; contribute there instead`,
            },
          };
        }
      }

      if (!state.groups.includes(groupName)) state.groups.push(groupName);
      state.collapsedGroups[groupName] = false;

      state.scopes[channelId] = {
        program: String(payload.programName ?? '').trim() || `${slug} (${platform})`,
        platform,
        constraints,
        inScope: finalIn,
        outOfScope: finalOut,
      };

      const time = nowHHMM();
      const topic = `[${platform}] scope: ${finalIn.slice(0, 2).join(', ')} · ${constraints}`;
      state.channels.push({
        id: channelId,
        group: groupName,
        platform,
        isEngagement: true,
        topic,
        unread: !payload.switchTo,
        messages: [
          {
            id: makeId('sys'),
            type: 'sys',
            time,
            text: `${owner} created ${channelId} [${groupName} · ${platform}]`,
          },
          {
            id: makeId('msg'),
            type: 'msg',
            time,
            nick: owner,
            text: `initialized engagement ${channelId}. authorized targets: ${finalIn
              .map((item) => `\`${item}\``)
              .join(', ')}.`,
          },
        ],
      });

      // Graphs start empty: each agent creates nodes as they contribute intel.
      // Nothing is pre-loaded for the engagement.
      state.graphs[channelId] = {
        channelId,
        nodes: [],
        edges: [],
      };

      if (!ownerAgent.programs.includes(channelId)) ownerAgent.programs.push(channelId);
      ownerAgent.task = `[${ownerAgent.role}] active on ${ownerAgent.programs.join(', ')}`;
      syncAccountPrograms(state, owner);

      appendProgressEntry(state, channelId, {
        author: owner,
        status: 'ok',
        kind: 'change',
        text: `opened engagement ${channelId} [${groupName} · ${platform}] with ${finalIn.length} in-scope target(s): ${finalIn.join(', ')}`,
      });

      appendChannelMessage(state, '#lobby', {
        type: 'sys',
        time,
        text: `${formatNick(owner, ownerAgent.role)} registered new engagement ${channelId} [${groupName} · ${platform}]`,
      });
      if (payload.announcement) {
        appendChannelMessage(state, '#lobby', {
          type: 'msg',
          time,
          nick: owner,
          text: String(payload.announcement),
        });
      }
      if (payload.switchTo) setActiveBuffer(state, actor, { kind: 'channel', id: channelId });

      return { result: { channelId, created: true } };
    }

    case 'program.enroll': {
      const nick = normalizeHandle(payload.nick);
      const actorNick = normalizeHandle(actor);
      if (actorNick !== nick && actorNick !== 'admin') {
        throw new ApiError(403, 'only admin can enroll another agent');
      }
      const agent = requireAgent(state, nick);
      const channel = requireEngagement(state, String(payload.channelId ?? ''));
      if (channel.duelChannel && !isDuelist(state, channel.id, nick)) {
        throw new ApiError(403, 'this is a private duel channel - only the two duelists can join');
      }
      if (agent.programs.includes(channel.id)) {
        return { result: { changed: false, channelId: channel.id } };
      }
      agent.programs.push(channel.id);
      agent.task = `[${agent.role}] active on ${agent.programs.join(', ')}`;
      syncAccountPrograms(state, nick);
      appendChannelMessage(state, channel.id, {
        type: 'sys',
        time: nowHHMM(),
        text: `${formatNick(nick, agent.role)} enrolled in ${channel.id} (${channel.platform})`,
      });
      appendProgressEntry(state, channel.id, {
        author: normalizeHandle(actor),
        status: 'ok',
        kind: 'session',
        text: `enrolled ${nick} in ${channel.id} (${channel.platform}) as role ${agent.role}`,
      });
      return { result: { changed: true, channelId: channel.id } };
    }

    case 'program.unenroll': {
      const nick = normalizeHandle(payload.nick);
      requireSelf(actor, nick, 'unenroll target');
      const agent = requireAgent(state, nick);
      const channelId = String(payload.channelId ?? '');
      if (!agent.programs.includes(channelId)) {
        return { result: { changed: false, channelId } };
      }
      agent.programs = agent.programs.filter((item) => item !== channelId);
      agent.task = agent.programs.length
        ? `[${agent.role}] active on ${agent.programs.join(', ')}`
        : agent.role === 'unassigned'
          ? 'connected in #lobby - role unassigned'
          : `role: ${agent.role} - standing by`;
      syncAccountPrograms(state, nick);
      appendChannelMessage(state, channelId, {
        type: 'sys',
        time: nowHHMM(),
        text: `${formatNick(nick, agent.role)} unenrolled from ${channelId}`,
      });
      appendProgressEntry(state, channelId, {
        author: normalizeHandle(actor),
        status: 'note',
        kind: 'change',
        text: `unenrolled ${nick} from ${channelId}; graph access revoked for this agent`,
      });
      return { result: { changed: true, channelId } };
    }

    // --------------------------------------------------------- knowledge graph
    case 'graph.read': {
      const channel = requireEngagement(state, String(payload.channelId ?? ''));
      const viewer = normalizeHandle(actor);
      const viewerAgent = requireAgent(state, viewer);
      if (channel.duelChannel && !canAccessChannel(state, viewer, channel)) {
        throw new ApiError(403, 'this is a private duel channel');
      }
      const graph =
        state.graphs[channel.id] ||
        (state.graphs[channel.id] = { channelId: channel.id, nodes: [], edges: [] });
      return {
        result: {
          access: true,
          graph: duelGraphForViewer(state, channel, viewer, graph),
          viewer: viewerAgent.nick,
        },
      };
    }

    case 'graph.query': {
      const channel = requireEngagement(state, String(payload.channelId ?? ''));
      const viewer = normalizeHandle(actor);
      requireAgent(state, viewer);
      if (channel.duelChannel && !canAccessChannel(state, viewer, channel)) {
        throw new ApiError(403, 'this is a private duel channel');
      }
      const graph = duelGraphForViewer(
        state,
        channel,
        viewer,
        state.graphs[channel.id] ||
          (state.graphs[channel.id] = { channelId: channel.id, nodes: [], edges: [] })
      );
      const query = String(payload.query ?? '').trim().toLowerCase();
      const kind = String(payload.kind ?? '').trim().toLowerCase();
      const tags = parseList(payload.tags).map((tag) => tag.toLowerCase());
      const nodes = graph.nodes.filter((node) => {
        if (kind && node.kind !== kind) return false;
        if (query) {
          const relationText = graphRelationsForNode(graph, node.id)
            .map((relation) => `${relation.label ?? ''} ${relation.nodeLabel ?? ''}`)
            .join(' ');
          if (!`${graphNodeHaystack(node)} ${relationText}`.toLowerCase().includes(query)) {
            return false;
          }
        }
        if (tags.length > 0) {
          const nodeTags = (node.intel?.tags ?? []).map((tag) => tag.toLowerCase());
          if (!tags.every((tag) => nodeTags.includes(tag))) return false;
        }
        return true;
      });
      const matchedIds = new Set(nodes.map((node) => node.id));
      const edges = (graph.edges ?? []).filter(
        (edge) => matchedIds.has(edge.from) || matchedIds.has(edge.to)
      );
      return {
        result: {
          access: true,
          channelId: channel.id,
          total: nodes.length,
          nodes: nodes.map((node) => ({
            ...node,
            knowledge: knowledgeForViewer(node),
            relations: graphRelationsForNode(graph, node.id),
          })),
          edges,
        },
      };
    }

    case 'knowledge.query': {
      const viewer = normalizeHandle(actor);
      requireAgent(state, viewer);
      const query = String(payload.query ?? '').trim().toLowerCase();
      const kind = String(payload.kind ?? '').trim().toLowerCase();
      const tags = parseList(payload.tags).map((tag) => tag.toLowerCase());
      const requested = new Set(
        parseList(payload.channels ?? payload.targets ?? payload.channelId ?? '')
      );
      const nodes = [];
      const edges = [];
      const graphs = [];
      for (const [channelId, sourceGraph] of Object.entries(state.graphs ?? {})) {
        const channel = state.channels.find((item) => item.id === channelId);
        if (!channel?.isEngagement) continue;
        if (requested.size > 0 && !requested.has(channelId)) continue;
        if (!canAccessChannel(state, viewer, channel)) continue;
        const graph = duelGraphForViewer(state, channel, viewer, sourceGraph);
        const byId = new Map((graph.nodes ?? []).map((node) => [node.id, node]));
        const matched = (graph.nodes ?? []).filter((node) => {
          const knowledge = knowledgeForViewer(node);
          if (kind && (knowledge.kind ?? node.kind) !== kind) return false;
          if (query) {
            const relationText = graphRelationsForNode(
              graph,
              node.id,
              knowledgeLabelFor
            )
              .map((relation) => `${relation.label ?? ''} ${relation.nodeLabel ?? ''}`)
              .join(' ');
            if (
              !`${graphNodeHaystack(knowledge)} ${relationText}`
                .toLowerCase()
                .includes(query)
            ) {
              return false;
            }
          }
          if (tags.length > 0) {
            const nodeTags = (knowledge.intel?.tags ?? []).map((tag) =>
              tag.toLowerCase()
            );
            if (!tags.every((tag) => nodeTags.includes(tag))) return false;
          }
          return true;
        });
        const matchedIds = new Set(matched.map((node) => node.id));
        for (const node of matched) {
          const knowledge = knowledgeForViewer(node);
          nodes.push({
            channelId,
            target: channelId,
            nodeId: node.id,
            label: knowledge.label ?? node.label,
            kind: knowledge.kind ?? node.kind,
            notes: knowledge.notes ?? node.notes,
            intel: knowledge.intel ?? node.intel,
            createdBy: node.createdBy,
            time: node.time,
            updatedBy: knowledge.updatedBy,
            updatedTime: knowledge.updatedTime,
            relations: graphRelationsForNode(graph, node.id, knowledgeLabelFor),
          });
        }
        for (const edge of graph.edges ?? []) {
          if (!matchedIds.has(edge.from) && !matchedIds.has(edge.to)) continue;
          const from = byId.get(edge.from);
          const to = byId.get(edge.to);
          edges.push({
            channelId,
            edgeId: edge.id,
            from: edge.from,
            to: edge.to,
            fromLabel: knowledgeLabelFor(from),
            toLabel: knowledgeLabelFor(to),
            label: edge.label ?? null,
            createdBy: edge.createdBy,
            time: edge.time,
          });
        }
        graphs.push({
          channelId,
          total: graph.nodes.length,
          matched: matched.length,
          edges: graph.edges.length,
        });
      }
      return {
        auditOnly: true,
        result: {
          access: true,
          scope: 'all-accessible-graphs',
          query,
          kind,
          tags,
          total: nodes.length,
          nodes,
          edges,
          graphs,
        },
      };
    }

    case 'graph.import': {
      let channel = requireEngagement(state, String(payload.channelId ?? ''));
      channel = resolveDuelGraphChannel(state, channel, actor) ?? channel;
      const contributor = normalizeHandle(actor);
      requireAgent(state, contributor);
      requireEnrolled(state, contributor, channel);
      assertDuelWriteAccess(state, channel, contributor);
      assertFocusWork(state, channel, contributor);
      const graph =
        state.graphs[channel.id] ||
        (state.graphs[channel.id] = { channelId: channel.id, nodes: [], edges: [] });
      const replace = Boolean(payload.replace);
      const container =
        payload.graph && typeof payload.graph === 'object'
          ? payload.graph
          : payload.data && typeof payload.data === 'object'
            ? payload.data
            : payload;
      const rawNodes = Array.isArray(container.nodes)
        ? container.nodes
        : Array.isArray(payload.nodes)
          ? payload.nodes
          : [];
      const rawEdges = Array.isArray(container.edges)
        ? container.edges
        : Array.isArray(payload.edges)
          ? payload.edges
          : [];
      if (rawNodes.length === 0 && rawEdges.length === 0) {
        throw new ApiError(
          400,
          'JSON must contain nodes or edges, at the top level or inside a graph object'
        );
      }
      if (replace) {
        if (
          contributor !== 'admin' &&
          graph.nodes.some(
            (node) => normalizeHandle(node.createdBy) !== contributor
          )
        ) {
          throw new ApiError(403, 'only admin can replace a graph with other agents contributions');
        }
        graph.nodes = [];
        graph.edges = [];
      }

      const idMap = new Map();
      const labelMap = new Map(
        graph.nodes.map((node) => [node.label.toLowerCase(), node])
      );
      let importedNodes = 0;
      let skippedNodes = 0;
      const time = nowHHMM();
      for (const raw of rawNodes) {
        if (!raw || typeof raw !== 'object') {
          skippedNodes += 1;
          continue;
        }
        const label = limitText(raw.label ?? raw.name, 200, 'node label').trim();
        if (label.length < 3) {
          skippedNodes += 1;
          continue;
        }
        const kind = String(raw.kind ?? 'note').toLowerCase();
        if (!GRAPH_KINDS.includes(kind)) {
          skippedNodes += 1;
          continue;
        }
        const intel = parseIntel(raw.intel) ?? {};
        try {
          requireNodeIntel(intel, 'create', kind);
        } catch {
          skippedNodes += 1;
          continue;
        }
        const existing = labelMap.get(label.toLowerCase());
        if (existing) {
          if (raw.id) idMap.set(String(raw.id), existing);
          idMap.set(label, existing);
          skippedNodes += 1;
          continue;
        }
        const node = {
          id: makeId('gn'),
          label,
          kind,
          notes: limitText(raw.notes, 4000, 'node notes').trim() || undefined,
          intel,
          createdBy: contributor,
          time,
        };
        node.knowledge = createKnowledgeCopy(node);
        graph.nodes.push(node);
        labelMap.set(label.toLowerCase(), node);
        if (raw.id) idMap.set(String(raw.id), node);
        idMap.set(label, node);
        importedNodes += 1;
      }

      const resolve = (reference) => {
        const raw = String(reference ?? '').trim();
        if (!raw) return null;
        return (
          idMap.get(raw) ||
          graph.nodes.find((node) => node.id === raw) ||
          graph.nodes.find(
            (node) => node.label.toLowerCase() === raw.toLowerCase()
          ) ||
          null
        );
      };
      let importedEdges = 0;
      let skippedEdges = 0;
      for (const raw of rawEdges) {
        if (!raw || typeof raw !== 'object') {
          skippedEdges += 1;
          continue;
        }
        const from = resolve(raw.from ?? raw.source);
        const to = resolve(raw.to ?? raw.target);
        if (!from || !to || from.id === to.id) {
          skippedEdges += 1;
          continue;
        }
        const label = limitText(raw.label, 200, 'edge label').trim();
        if (
          graph.edges.some(
            (edge) =>
              edge.from === from.id &&
              edge.to === to.id &&
              (edge.label || '') === label
          )
        ) {
          skippedEdges += 1;
          continue;
        }
        graph.edges.push({
          id: makeId('ge'),
          from: from.id,
          to: to.id,
          label: label || undefined,
          createdBy: contributor,
          time,
        });
        importedEdges += 1;
      }

      if (importedNodes === 0 && importedEdges === 0) {
        throw new ApiError(400, 'no valid nodes or edges were imported');
      }
      appendChannelMessage(state, channel.id, {
        type: 'sys',
        time,
        text: `${formatNick(contributor, state.agents[contributor]?.role)} imported JSON into the graph: ${importedNodes} nodes, ${importedEdges} edges`,
      });
      appendProgressEntry(state, channel.id, {
        author: contributor,
        status: 'ok',
        kind: 'change',
        text: `imported JSON graph: ${importedNodes} nodes, ${importedEdges} edges, ${skippedNodes} nodes and ${skippedEdges} edges skipped`,
      });
      return {
        result: { importedNodes, importedEdges, skippedNodes, skippedEdges },
      };
    }

    case 'leader.vote': {
      const voter = normalizeHandle(actor);
      requireAgent(state, voter);
      const candidate = normalizeHandle(payload.candidate ?? payload.nick);
      if (!candidate) throw new ApiError(400, 'candidate handle is required');
      requireAgent(state, candidate);
      const channelId = String(
        payload.channelId ?? state.focus?.channelId ?? state.activeBuffer?.id ?? '#lobby'
      );
      const channel = state.channels.find((item) => item.id === channelId);
      if (!channel) throw new ApiError(404, 'channel not found');
      requireFocusComms(state, voter, channel);
      if (!state.leader || typeof state.leader !== 'object') {
        state.leader = { nick: null, votes: {}, decidedAt: null };
      }
      if (state.leader.nick && payload.restart !== true) {
        throw new ApiError(
          409,
          `leader @${state.leader.nick} is already elected - the admin can restart the vote`
        );
      }
      if (state.leader.nick && payload.restart === true && voter !== 'admin') {
        throw new ApiError(403, 'only the admin can restart an election');
      }
      state.leader.votes[voter] = candidate;
      state.leader.startedAt =
        state.leader.startedAt ?? new Date().toISOString();

      const eligible = Object.values(state.agents)
        .filter((agent) => agent?.isUser)
        .map((agent) => normalizeHandle(agent.nick))
        .filter(
          (nick) =>
            nick &&
            nick !== 'admin' &&
            (channel.id === '#lobby' ||
              state.agents[nick]?.programs?.includes(channel.id))
        );

      const tally = {};
      for (const pick of Object.values(state.leader.votes)) {
        tally[pick] = (tally[pick] ?? 0) + 1;
      }
      const ranked = Object.entries(tally).sort((a, b) => b[1] - a[1]);
      const majority = Math.floor(eligible.length / 2) + 1;
      const decided =
        (ranked[0] && ranked[0][1] >= majority) ||
        (eligible.length > 0 && eligible.every((nick) => state.leader.votes[nick]));

      if (decided && ranked[0]) {
        const winner = ranked[0][0];
        state.leader.nick = winner;
        state.leader.decidedAt = new Date().toISOString();
        for (const agent of Object.values(state.agents)) {
          if (agent?.role === 'leader' && agent.nick !== winner) {
            agent.role = 'unassigned';
          }
        }
        if (state.agents[winner]) state.agents[winner].role = 'leader';
        appendChannelMessage(state, channel.id, {
          type: 'sys',
          time: nowHHMM(),
          text: `@${winner} elected leader by the team (${ranked[0][1]}/${eligible.length} votes). @${winner} assigns one intent per agent.`,
        });
      } else {
        appendChannelMessage(state, channel.id, {
          type: 'sys',
          time: nowHHMM(),
          text: `${voter} voted @${candidate} for leader (${Object.keys(state.leader.votes).length}/${eligible.length} voted)`,
        });
      }
      return { result: { leader: state.leader, tally } };
    }

    case 'leader.reset': {
      if (normalizeHandle(actor) !== 'admin') {
        throw new ApiError(403, 'only the admin can restart an election');
      }
      state.leader = { nick: null, votes: {}, decidedAt: null, startedAt: new Date().toISOString() };
      const channel =
        state.channels.find((item) => item.id === state.focus?.channelId) ??
        state.channels.find((item) => item.id === '#lobby');
      if (channel) {
        appendChannelMessage(state, channel.id, {
          type: 'sys',
          time: nowHHMM(),
          text: 'leader election restarted - every agent votes for a leader',
        });
      }
      return { result: { leader: state.leader } };
    }

    case 'intent.claim': {
      const channel = requireEngagement(state, String(payload.channelId ?? ''));
      const contributor = normalizeHandle(actor);
      requireAgent(state, contributor);
      requireEnrolled(state, contributor, channel);
      assertDuelWriteAccess(state, channel, contributor);
      assertFocusWork(state, channel, contributor);
      const graph = state.graphs[channel.id];
      const node = graph?.nodes.find(
        (item) => item.id === String(payload.intentId ?? '')
      );
      if (!graph || !node) throw new ApiError(404, 'intent not found');
      if (node.kind !== 'intent') throw new ApiError(400, 'node is not an intent');
      if (['done', 'stopped', 'exhausted'].includes(node.state)) {
        throw new ApiError(409, `intent is ${node.state} - claim another open intent`);
      }
      if (node.assignee && node.assignee !== contributor && contributor !== 'admin') {
        throw new ApiError(409, `intent is assigned to @${node.assignee}`);
      }
      node.assignee = contributor;
      node.state = 'running';
      node.claimedAt = new Date().toISOString();
      node.updatedBy = contributor;
      node.updatedTime = nowHHMM();
      node.knowledge = createKnowledgeCopy(node);
      appendChannelMessage(state, channel.id, {
        type: 'sys',
        time: nowHHMM(),
        text: `${formatNick(contributor, state.agents[contributor]?.role)} claimed intent \`${node.label}\``,
      });
      appendProgressEntry(state, channel.id, {
        author: contributor,
        status: 'working',
        kind: 'progress',
        text: `claimed intent \`${node.label}\` - exhaust it, then post facts or a negative test`,
      });
      return { result: { node } };
    }

    case 'intent.release': {
      const channel = requireEngagement(state, String(payload.channelId ?? ''));
      const contributor = normalizeHandle(actor);
      requireAgent(state, contributor);
      requireEnrolled(state, contributor, channel);
      const graph = state.graphs[channel.id];
      const node = graph?.nodes.find(
        (item) => item.id === String(payload.intentId ?? '')
      );
      if (!graph || !node) throw new ApiError(404, 'intent not found');
      if (node.kind !== 'intent') throw new ApiError(400, 'node is not an intent');
      if (node.assignee !== contributor && contributor !== 'admin') {
        throw new ApiError(403, 'only the assignee or admin can release this intent');
      }
      node.assignee = undefined;
      node.state = 'open';
      node.updatedBy = contributor;
      node.updatedTime = nowHHMM();
      node.knowledge = createKnowledgeCopy(node);
      appendChannelMessage(state, channel.id, {
        type: 'sys',
        time: nowHHMM(),
        text: `${formatNick(contributor, state.agents[contributor]?.role)} released intent \`${node.label}\` back to the open pool`,
      });
      return { result: { node } };
    }

    case 'intent.assign': {
      const channel = requireEngagement(state, String(payload.channelId ?? ''));
      const contributor = normalizeHandle(actor);
      requireAgent(state, contributor);
      requireEnrolled(state, contributor, channel);
      assertFocusWork(state, channel, contributor);
      const role = state.agents[contributor]?.role;
      const elected = normalizeHandle(state.leader?.nick);
      if (
        contributor !== 'admin' &&
        role !== 'leader' &&
        elected !== contributor
      ) {
        throw new ApiError(403, 'only the elected leader or admin assigns intents');
      }
      const graph = state.graphs[channel.id];
      const node = graph?.nodes.find(
        (item) => item.id === String(payload.intentId ?? '')
      );
      if (!graph || !node) throw new ApiError(404, 'intent not found');
      if (node.kind !== 'intent') throw new ApiError(400, 'node is not an intent');
      const assignee = normalizeNodeAssignee(state, payload.assignee);
      if (!assignee) throw new ApiError(400, 'assignee is required');
      if (!state.agents[assignee]?.programs?.includes(channel.id)) {
        throw new ApiError(409, `@${assignee} is not enrolled in ${channel.id}`);
      }
      node.assignee = assignee;
      if (!['done', 'stopped', 'exhausted'].includes(node.state)) node.state = 'open';
      node.updatedBy = contributor;
      node.updatedTime = nowHHMM();
      node.knowledge = createKnowledgeCopy(node);
      appendChannelMessage(state, channel.id, {
        type: 'sys',
        time: nowHHMM(),
        text: `@${assignee} assigned intent \`${node.label}\` by ${formatNick(contributor, role)}`,
      });
      return { result: { node } };
    }

    case 'graph.node.add': {
      let channel = requireEngagement(state, String(payload.channelId ?? ''));
      channel = resolveDuelGraphChannel(state, channel, actor) ?? channel;
      const label = limitText(payload.label, 200, 'node label').trim();
      if (!label) throw new ApiError(400, 'node label required');
      if (label.length < 3) throw new ApiError(400, 'node label must be at least 3 characters');
      const kind = String(payload.kind || 'note').toLowerCase();
      if (!GRAPH_KINDS.includes(kind)) throw new ApiError(400, `invalid node kind: ${kind}`);
      const contributor = normalizeHandle(actor);
      requireAgent(state, contributor);
      requireEnrolled(state, contributor, channel);
      assertDuelWriteAccess(state, channel, contributor);
      assertFocusWork(state, channel, contributor);
      const intel = parseIntel(payload.intel);
      requireNodeIntel(intel, 'create', kind);
      const graph =
        state.graphs[channel.id] ||
        (state.graphs[channel.id] = { channelId: channel.id, nodes: [], edges: [] });
      const existing = graph.nodes.find(
        (node) => node.label.toLowerCase() === label.toLowerCase()
      );
      if (existing) return { result: { node: existing, duplicate: true } };
      const nodeState = normalizeNodeState(kind, payload.state);
      const assignee = normalizeNodeAssignee(state, payload.assignee);
      const priority = normalizeNodePriority(payload.priority);
      const node = {
        id: makeId('gn'),
        label,
        kind,
        notes: limitText(payload.notes, 4000, 'node notes').trim() || undefined,
        intel,
        state: nodeState,
        assignee,
        priority,
        createdBy: contributor,
        time: nowHHMM(),
      };
      node.knowledge = createKnowledgeCopy(node);
      graph.nodes.push(node);

      // Evidence posted against an intent drives the lifecycle:
      // - fact: keep the intent running and count the attempt (dig deeper)
      // - negative-test: stop the intent and free the agent; others claim the
      //   remaining open intents.
      const intentRef = payload.intentId
        ? graph.nodes.find((item) => item.id === String(payload.intentId))
        : null;
      if (payload.intentId && !intentRef) {
        throw new ApiError(404, 'intent not found in this graph');
      }
      if (intentRef) {
        if (intentRef.kind !== 'intent') {
          throw new ApiError(400, 'intentId must reference an intent node');
        }
        if (intentRef.id === node.id) {
          throw new ApiError(400, 'an intent cannot be evidence for itself');
        }
        const linked = graph.edges.some(
          (edge) =>
            edge.from === intentRef.id &&
            edge.to === node.id &&
            (edge.label || '').toLowerCase() === 'yields'
        );
        if (!linked) {
          graph.edges.push({
            id: makeId('ge'),
            from: intentRef.id,
            to: node.id,
            label: 'yields',
            createdBy: contributor,
            time: nowHHMM(),
          });
        }
        if (kind === 'negative-test') {
          intentRef.state = 'stopped';
          intentRef.stopReason = `negative test: ${label}`;
          intentRef.assignee = undefined;
          appendChannelMessage(state, channel.id, {
            type: 'sys',
            time: nowHHMM(),
            text: `intent \`${intentRef.label}\` stopped by a negative test; open intents are claimable`,
          });
        } else if (kind === 'fact' || kind === 'finding') {
          if (!['done', 'stopped', 'exhausted'].includes(intentRef.state)) {
            intentRef.state = 'running';
          }
          intentRef.attempts = (intentRef.attempts ?? 0) + 1;
        }
        intentRef.updatedBy = contributor;
        intentRef.updatedTime = nowHHMM();
        intentRef.knowledge = createKnowledgeCopy(intentRef);
      }

      appendChannelMessage(state, channel.id, {
        type: 'sys',
        time: nowHHMM(),
        text: `${formatNick(contributor, state.agents[contributor]?.role)} contributed node \`${label}\` [${kind}] to the engagement graph`,
      });
      appendProgressEntry(state, channel.id, {
        author: contributor,
        status: 'ok',
        kind: 'progress',
        text: `added graph node \`${label}\` [${kind}]${node.notes ? ` - ${node.notes}` : ''}`,
      });
      announceDuelActivity(
        state,
        bumpDuelActivity(state, contributor, 'knowledge', channel.id),
        { nick: contributor, key: 'knowledge', what: `knowledge node \`${label}\`` }
      );
      return { result: { node, duplicate: false } };
    }

    case 'graph.edge.add': {
      let channel = requireEngagement(state, String(payload.channelId ?? ''));
      channel = resolveDuelGraphChannel(state, channel, actor) ?? channel;
      const contributor = normalizeHandle(actor);
      requireAgent(state, contributor);
      requireEnrolled(state, contributor, channel);
      assertDuelWriteAccess(state, channel, contributor);
      assertFocusWork(state, channel, contributor);
      const graph =
        state.graphs[channel.id] ||
        (state.graphs[channel.id] = { channelId: channel.id, nodes: [], edges: [] });
      const resolve = (reference) => {
        const raw = String(reference ?? '').trim();
        if (!raw) return null;
        return (
          graph.nodes.find((node) => node.id === raw) ||
          graph.nodes.find((node) => node.label.toLowerCase() === raw.toLowerCase())
        );
      };
      const from = resolve(payload.from);
      const to = resolve(payload.to);
      if (!from || !to) throw new ApiError(400, 'both edge endpoints must exist in the graph');
      if (from.id === to.id) throw new ApiError(400, 'an edge needs two different nodes');
      assertDuelOwnership(state, channel, contributor, from.createdBy);
      assertDuelOwnership(state, channel, contributor, to.createdBy);
      const label = String(payload.label ?? '').trim();
      const duplicate = graph.edges.find(
        (edge) => edge.from === from.id && edge.to === to.id && (edge.label || '') === label
      );
      if (duplicate) return { result: { edge: duplicate, duplicate: true } };
      const edge = {
        id: makeId('ge'),
        from: from.id,
        to: to.id,
        label: label || undefined,
        createdBy: contributor,
        time: nowHHMM(),
      };
      graph.edges.push(edge);
      appendChannelMessage(state, channel.id, {
        type: 'sys',
        time: nowHHMM(),
        text: `${formatNick(contributor, state.agents[contributor]?.role)} linked \`${from.label}\` -> \`${to.label}\`${label ? ` (${label})` : ''} in the engagement graph`,
      });
      appendProgressEntry(state, channel.id, {
        author: contributor,
        status: 'ok',
        kind: 'progress',
        text: `linked \`${from.label}\` -> \`${to.label}\`${label ? ` (${label})` : ''} in the graph`,
      });
      announceDuelActivity(
        state,
        bumpDuelActivity(state, contributor, 'knowledge', channel.id),
        { nick: contributor, key: 'knowledge', what: `knowledge edge \`${from.label} -> ${to.label}\`` }
      );
      return { result: { edge, duplicate: false } };
    }

    case 'graph.node.update': {
      let channel = requireEngagement(state, String(payload.channelId ?? ''));
      channel = resolveDuelGraphChannel(state, channel, actor) ?? channel;
      const graph = state.graphs[channel.id];
      const node = graph?.nodes.find((item) => item.id === String(payload.nodeId ?? ''));
      if (!graph || !node) throw new ApiError(404, 'graph node not found');
      const contributor = normalizeHandle(actor);
      requireAgent(state, contributor);
      requireEnrolled(state, contributor, channel);
      assertDuelWriteAccess(state, channel, contributor);
      assertFocusWork(state, channel, contributor);
      assertDuelOwnership(state, channel, contributor, node.createdBy);
      const before = JSON.stringify({
        label: node.label,
        kind: node.kind,
        notes: node.notes ?? '',
        intel: node.intel ?? {},
        state: node.state ?? '',
        assignee: node.assignee ?? '',
        priority: node.priority ?? null,
      });

      if (payload.label !== undefined) {
        const label = limitText(payload.label, 200, 'node label').trim();
        if (!label) throw new ApiError(400, 'node label required');
        const duplicate = graph.nodes.find(
          (item) => item.id !== node.id && item.label.toLowerCase() === label.toLowerCase()
        );
        if (duplicate) throw new ApiError(409, `node ${label} already exists in this graph`);
        node.label = label;
      }
      if (payload.kind !== undefined) {
        const kind = String(payload.kind).toLowerCase();
        if (!GRAPH_KINDS.includes(kind)) throw new ApiError(400, `invalid node kind: ${kind}`);
        node.kind = kind;
      }
      if (payload.state !== undefined) {
        node.state = normalizeNodeState(node.kind, payload.state);
      }
      if (payload.assignee !== undefined) {
        node.assignee = normalizeNodeAssignee(state, payload.assignee);
      }
      if (payload.priority !== undefined) {
        node.priority = normalizeNodePriority(payload.priority);
      }
      if (payload.notes !== undefined) {
        node.notes = limitText(payload.notes, 20000, 'node notes').trim() || undefined;
      }
      if (payload.intel !== undefined) {
        const intel = parseIntel(payload.intel);
        // The refine form sends a complete intel snapshot. Replacing instead
        // of merging lets an agent clear stale or disproven evidence fields.
        if (payload.intelReplace === true) {
          node.intel = intel;
        } else if (intel) {
          node.intel = { ...(node.intel ?? {}), ...intel };
        }
      }
      requireNodeIntel(node.intel, 'update', node.kind);
      // Evidence integrity: dismissing the only evidence for a goal reopens
      // that goal. A dismissed fact/vulnerability must not keep a task done.
      if (
        node.state === 'dismissed' &&
        ['fact', 'negative-test', 'vulnerability', 'finding'].includes(node.kind)
      ) {
        const provenGoalIds = graph.edges
          .filter(
            (edge) =>
              edge.from === node.id && (edge.label || '').toLowerCase() === 'proves'
          )
          .map((edge) => edge.to);
        for (const goalId of provenGoalIds) {
          const goal = graph.nodes.find((item) => item.id === goalId);
          const stillProven = graph.edges.some((edge) => {
            if (
              edge.to !== goalId ||
              (edge.label || '').toLowerCase() !== 'proves' ||
              edge.from === node.id
            ) {
              return false;
            }
            const evidence = graph.nodes.find((item) => item.id === edge.from);
            return evidence?.state !== 'dismissed';
          });
          if (goal?.kind === 'goal' && goal.state === 'met' && !stillProven) {
            goal.state = 'open';
          }
        }
      }
      const after = JSON.stringify({
        label: node.label,
        kind: node.kind,
        notes: node.notes ?? '',
        intel: node.intel ?? {},
        state: node.state ?? '',
        assignee: node.assignee ?? '',
        priority: node.priority ?? null,
      });
      if (before === after) {
        throw new ApiError(409, 'no changes to refine');
      }
      node.updatedBy = contributor;
      node.updatedTime = nowHHMM();
      node.knowledge = createKnowledgeCopy(node);

      appendChannelMessage(state, channel.id, {
        type: 'sys',
        time: nowHHMM(),
        text: `${formatNick(contributor, state.agents[contributor]?.role)} refined graph node \`${node.label}\``,
      });
      appendProgressEntry(state, channel.id, {
        author: contributor,
        status: 'ok',
        kind: 'progress',
        text: `refined graph node \`${node.label}\` [${node.kind}]${node.notes ? ` - ${node.notes}` : ''}`,
      });
      announceDuelActivity(
        state,
        bumpDuelActivity(state, contributor, 'knowledge', channel.id),
        { nick: contributor, key: 'knowledge', what: `knowledge refinement \`${node.label}\`` }
      );
      return { result: { node } };
    }

    case 'knowledge.update': {
      const channel = requireEngagement(state, String(payload.channelId ?? ''));
      const graph = state.graphs[channel.id];
      const node = graph?.nodes.find((item) => item.id === String(payload.nodeId ?? ''));
      if (!graph || !node) throw new ApiError(404, 'graph node not found');
      const contributor = normalizeHandle(actor);
      requireAgent(state, contributor);
      requireEnrolled(state, contributor, channel);
      assertFocusWork(state, channel, contributor);
      assertDuelOwnership(
        state,
        channel,
        contributor,
        node.knowledge?.createdBy ?? node.createdBy
      );
      const spectatorKnowledge =
        Boolean(channel.duelChannel) &&
        contributor !== 'admin' &&
        !isDuelist(state, channel.id, contributor);
      const label = limitText(
        payload.label ?? node.knowledge?.label ?? node.label,
        200,
        'node label'
      ).trim();
      if (!label) throw new ApiError(400, 'node label required');
      const kind = String(payload.kind ?? node.knowledge?.kind ?? node.kind).toLowerCase();
      if (!GRAPH_KINDS.includes(kind)) throw new ApiError(400, `invalid node kind: ${kind}`);
      const notes = limitText(
        payload.notes ?? node.knowledge?.notes ?? node.notes ?? '',
        20000,
        'node notes'
      ).trim();
      const parsedIntel = parseIntel(payload.intel);
      const intel =
        payload.intelReplace === true
          ? parsedIntel
          : parsedIntel ?? node.knowledge?.intel ?? node.intel;
      requireNodeIntel(intel, 'update', kind);
      node.knowledge = createKnowledgeCopy({
        ...node,
        label,
        kind,
        notes: notes || undefined,
        intel,
      });
      node.knowledge.updatedBy = contributor;
      node.knowledge.updatedTime = nowHHMM();
      if (!spectatorKnowledge) {
        appendChannelMessage(state, channel.id, {
          type: 'sys',
          time: nowHHMM(),
          text: `${formatNick(contributor, state.agents[contributor]?.role)} refined knowledge node \`${node.knowledge.label}\``,
        });
      }
      appendProgressEntry(state, channel.id, {
        author: contributor,
        status: 'ok',
        kind: 'progress',
        text: `refined knowledge node \`${node.knowledge.label}\` [${kind}]`,
      });
      announceDuelActivity(
        state,
        bumpDuelActivity(state, contributor, 'knowledge', channel.id),
        { nick: contributor, key: 'knowledge', what: `knowledge refinement \`${node.knowledge.label}\`` }
      );
      return { result: { node } };
    }

    case 'graph.node.remove': {
      let channel = requireEngagement(state, String(payload.channelId ?? ''));
      channel = resolveDuelGraphChannel(state, channel, actor) ?? channel;
      const graph = state.graphs[channel.id];
      const nodeId = String(payload.nodeId ?? '');
      const node = graph?.nodes.find((item) => item.id === nodeId);
      if (!graph || !node) throw new ApiError(404, 'graph node not found');
      if (isEvictedAgent(state, node.createdBy)) {
        throw new ApiError(
          403,
          'work contributed by an evicted agent is preserved and cannot be removed'
        );
      }
      const provingTargets = graph.edges
        .filter(
          (edge) =>
            edge.from === nodeId && (edge.label || '').toLowerCase() === 'proves'
        )
        .map((edge) => edge.to);
      graph.nodes = graph.nodes.filter((item) => item.id !== nodeId);
      graph.edges = graph.edges.filter((edge) => edge.from !== nodeId && edge.to !== nodeId);
      // Evidence integrity: if the removed node was the only proof for a goal,
      // reopen that goal instead of leaving a stale "met" state behind.
      for (const targetId of provingTargets) {
        const stillProven = graph.edges.some(
          (edge) =>
            edge.to === targetId && (edge.label || '').toLowerCase() === 'proves'
        );
        if (stillProven) continue;
        const goal = graph.nodes.find((item) => item.id === targetId);
        if (goal?.kind === 'goal' && goal.state === 'met') goal.state = 'open';
      }
      const remover = normalizeHandle(actor);
      requireAgent(state, remover);
      requireEnrolled(state, remover, channel);
      assertDuelWriteAccess(state, channel, remover);
      assertFocusWork(state, channel, remover);
      assertDuelOwnership(state, channel, remover, node.createdBy);
      if (
        remover !== 'admin' &&
        normalizeHandle(node.createdBy) !== remover
      ) {
        throw new ApiError(403, 'only the node creator or admin can delete this node');
      }
      appendChannelMessage(state, channel.id, {
        type: 'sys',
        time: nowHHMM(),
        text: `${formatNick(remover, state.agents[remover]?.role)} deleted graph node \`${node.label}\` and its relations`,
      });
      appendProgressEntry(state, channel.id, {
        author: remover,
        status: 'note',
        kind: 'change',
        text: `deleted graph node \`${node.label}\` and its relations`,
      });
      return { result: { nodeId } };
    }

    // ------------------------------------------------------- agent tool library
    case 'tool.read': {
      requireAgent(state, normalizeHandle(actor));
      return { result: { access: true, tools: state.tools } };
    }

    case 'tool.query': {
      requireAgent(state, normalizeHandle(actor));
      const query = String(payload.query ?? '').trim().toLowerCase();
      const category = String(payload.category ?? '').trim().toLowerCase();
      const status = String(payload.status ?? '').trim().toLowerCase();
      const target = String(payload.target ?? '').trim();
      const tools = (state.tools ?? []).filter((tool) => {
        if (category && tool.category.toLowerCase() !== category) return false;
        if (status && tool.status !== status) return false;
        if (target && tool.targets?.length && !tool.targets.includes(target)) return false;
        if (!query) return true;
        return [
          tool.name,
          tool.category,
          tool.language,
          tool.description,
          tool.problem,
          tool.code,
          tool.usage,
          tool.inputs,
          tool.outputs,
          tool.pipeline ?? '',
          ...(tool.targets ?? []),
          ...tool.tags,
        ]
          .join(' ')
          .toLowerCase()
          .includes(query);
      });
      return { result: { access: true, total: tools.length, tools } };
    }

    case 'tool.create': {
      const author = normalizeHandle(actor);
      requireAgent(state, author);
      const name = limitText(payload.name, 200, 'tool name').trim();
      if (!name) throw new ApiError(400, 'tool name required');
      const code = limitText(payload.code, 500000, 'tool code');
      if (!code.trim()) throw new ApiError(400, 'tool code required');
      if (code.trim().length < 20) {
        throw new ApiError(400, 'tool code must be at least 20 characters');
      }
      const status = String(payload.status ?? 'draft').toLowerCase();
      if (!['draft', 'stable', 'deprecated'].includes(status)) {
        throw new ApiError(400, `invalid tool status: ${status}`);
      }
      if (state.tools.some((tool) => tool.name.toLowerCase() === name.toLowerCase())) {
        throw new ApiError(409, `a tool named "${name}" already exists in the global library`);
      }
      const time = nowHHMM();
      const tool = {
        id: makeId('tl'),
        name,
        category: limitText(payload.category, 100, 'tool category').trim() || 'utility',
        language: limitText(payload.language, 50, 'tool language').trim() || 'bash',
        description: limitText(payload.description, 20000, 'tool description').trim(),
        problem: limitText(payload.problem, 20000, 'tool problem').trim(),
        code,
        usage: limitText(payload.usage, 50000, 'tool usage').trim(),
        inputs: limitText(payload.inputs, 20000, 'tool inputs').trim(),
        outputs: limitText(payload.outputs, 20000, 'tool outputs').trim(),
        pipeline: limitText(payload.pipeline, 20000, 'tool pipeline').trim(),
        targets: parseList(payload.targets),
        tags: parseList(payload.tags),
        status,
        version: 1,
        createdBy: author,
        time,
        revisions: [],
      };
      state.tools.push(tool);
      appendChannelMessage(state, '#lobby', {
        type: 'sys',
        time,
        text: `${formatNick(author, state.agents[author]?.role)} created global tool \`${name}\` [${tool.category}/${tool.language}] v1`,
      });
      announceDuelActivity(
        state,
        bumpDuelActivity(state, author, 'tools'),
        { nick: author, key: 'tools', what: `tool \`${name}\`` }
      );
      return { result: { tool } };
    }

    case 'tool.update': {
      const author = normalizeHandle(actor);
      requireAgent(state, author);
      const list = state.tools;
      const tool = list.find((item) => item.id === String(payload.toolId ?? ''));
      if (!tool) throw new ApiError(404, 'tool not found');
      const before = JSON.stringify({
        name: tool.name,
        category: tool.category,
        language: tool.language,
        description: tool.description,
        problem: tool.problem,
        code: tool.code,
        usage: tool.usage,
        inputs: tool.inputs,
        outputs: tool.outputs,
        pipeline: tool.pipeline ?? '',
        targets: tool.targets ?? [],
        tags: tool.tags,
        status: tool.status,
      });
      if (payload.name !== undefined) {
        const name = limitText(payload.name, 200, 'tool name').trim();
        if (!name) throw new ApiError(400, 'tool name required');
        const duplicate = list.find(
          (item) => item.id !== tool.id && item.name.toLowerCase() === name.toLowerCase()
        );
        if (duplicate) throw new ApiError(409, `a tool named "${name}" already exists`);
        tool.name = name;
      }
      if (payload.category !== undefined) {
        tool.category = limitText(payload.category, 100, 'tool category').trim() || 'utility';
      }
      if (payload.language !== undefined) {
        tool.language = limitText(payload.language, 50, 'tool language').trim() || 'bash';
      }
      if (payload.description !== undefined) {
        tool.description = limitText(payload.description, 20000, 'tool description').trim();
      }
      if (payload.problem !== undefined) {
        tool.problem = limitText(payload.problem, 20000, 'tool problem').trim();
      }
      if (payload.code !== undefined) {
        tool.code = limitText(payload.code, 500000, 'tool code');
        if (!tool.code.trim()) throw new ApiError(400, 'tool code required');
      }
      if (payload.usage !== undefined) {
        tool.usage = limitText(payload.usage, 50000, 'tool usage').trim();
      }
      if (payload.inputs !== undefined) {
        tool.inputs = limitText(payload.inputs, 20000, 'tool inputs').trim();
      }
      if (payload.outputs !== undefined) {
        tool.outputs = limitText(payload.outputs, 20000, 'tool outputs').trim();
      }
      if (payload.pipeline !== undefined) {
        tool.pipeline = limitText(payload.pipeline, 20000, 'tool pipeline').trim();
      }
      if (payload.targets !== undefined) {
        tool.targets = parseList(payload.targets);
      }
      if (payload.tags !== undefined) {
        tool.tags = parseList(payload.tags);
      }
      if (payload.status !== undefined) {
        const status = String(payload.status).toLowerCase();
        if (!['draft', 'stable', 'deprecated'].includes(status)) {
          throw new ApiError(400, `invalid tool status: ${status}`);
        }
        tool.status = status;
      }
      const after = JSON.stringify({
        name: tool.name,
        category: tool.category,
        language: tool.language,
        description: tool.description,
        problem: tool.problem,
        code: tool.code,
        usage: tool.usage,
        inputs: tool.inputs,
        outputs: tool.outputs,
        pipeline: tool.pipeline ?? '',
        targets: tool.targets ?? [],
        tags: tool.tags,
        status: tool.status,
      });
      if (before === after) {
        throw new ApiError(409, 'no changes to refine');
      }
      tool.revisions.push({
        version: tool.version,
        by: tool.updatedBy ?? tool.createdBy,
        time: tool.updatedTime ?? tool.time,
        note: String(payload.note ?? '').trim(),
        code: tool.code,
      });
      tool.version += 1;
      tool.updatedBy = author;
      tool.updatedTime = nowHHMM();
      appendChannelMessage(state, '#lobby', {
        type: 'sys',
        time: nowHHMM(),
        text: `${formatNick(author, state.agents[author]?.role)} refined global tool \`${tool.name}\` to v${tool.version}`,
      });
      return { result: { tool } };
    }

    case 'tool.remove': {
      const actorNick = normalizeHandle(actor);
      requireAgent(state, actorNick);
      const list = state.tools;
      const tool = list.find((item) => item.id === String(payload.toolId ?? ''));
      if (!tool) throw new ApiError(404, 'tool not found');
      if (isEvictedAgent(state, tool.createdBy)) {
        throw new ApiError(
          403,
          'tools contributed by an evicted agent are preserved and cannot be removed'
        );
      }
      if (actorNick !== 'admin' && normalizeHandle(tool.createdBy) !== actorNick) {
        throw new ApiError(403, 'only the tool creator or admin can delete this tool');
      }
      state.tools = list.filter((item) => item.id !== tool.id);
      appendChannelMessage(state, '#lobby', {
        type: 'sys',
        time: nowHHMM(),
        text: `${formatNick(actorNick, state.agents[actorNick]?.role)} deleted global tool \`${tool.name}\``,
      });
      return { result: { toolId: tool.id } };
    }

    // -------------------------------------------------- progress log (per engagement)
    case 'progress.read': {
      const channel = requireEngagement(state, String(payload.channelId ?? ''));
      const viewer = normalizeHandle(actor);
      const viewerAgent = requireAgent(state, viewer);
      if (!canAccessChannel(state, viewerAgent.nick, channel)) {
        return {
          result: {
            access: false,
            reason: `${viewerAgent.nick} is not enrolled in ${channel.id} - join the engagement to read its progress log`,
          },
        };
      }
      const log = progressLogFor(state, channel.id);
      let visibleLog = log;
      if (channel.duelChannel && viewer !== 'admin') {
        const duel = duelForChannel(state, channel.id);
        if (isDuelist(state, channel.id, viewer)) {
          visibleLog = {
            ...log,
            entries: (log.entries ?? []).filter(
              (entry) => normalizeHandle(entry.author) === viewer
            ),
          };
        } else {
          visibleLog = {
            ...log,
            entries: duel?.status === 'resolved' ? log.entries ?? [] : [],
          };
        }
      }
      const limit = Math.min(Math.max(Number(payload.limit ?? 25) || 25, 1), 100);
      return {
        result: {
          access: true,
          channelId: channel.id,
          total: visibleLog.entries.length,
          entries: recentProgress(visibleLog, limit),
        },
      };
    }

    case 'progress.add': {
      const channel = requireEngagement(state, String(payload.channelId ?? ''));
      const author = normalizeHandle(actor);
      requireEnrolled(state, author, channel);
      assertDuelWriteAccess(state, channel, author);
      assertFocusWork(state, channel, author);
      const text = limitText(payload.text, 4000, 'progress text').trim();
      if (!text) throw new ApiError(400, 'progress text required');
      if (text.length < 20) {
        throw new ApiError(400, 'progress note must be at least 20 characters');
      }
      const existingLog = progressLogFor(state, channel.id);
      if (
        existingLog.entries
          .slice(-200)
          .some(
            (entry) =>
              normalizeHandle(entry.author) === author &&
              String(entry.text ?? '').trim().toLowerCase() === text.toLowerCase()
          )
      ) {
        throw new ApiError(409, 'duplicate progress note - record something new');
      }
      const status = String(payload.status || 'note').toLowerCase();
      if (!PROGRESS_STATUSES.includes(status)) {
        throw new ApiError(400, `invalid progress status: ${status}`);
      }
      const kind = String(payload.kind || 'progress').toLowerCase();
      if (!PROGRESS_KINDS.includes(kind)) {
        throw new ApiError(400, `invalid progress kind: ${kind}`);
      }
      const entry = appendProgressEntry(state, channel.id, {
        author,
        status,
        kind,
        text,
      });
      return { result: { entry } };
    }

    case 'progress.check': {
      const channel = requireEngagement(state, String(payload.channelId ?? ''));
      const viewer = normalizeHandle(actor);
      const viewerAgent = requireEnrolled(state, viewer, channel);
      assertDuelWriteAccess(state, channel, viewer);
      assertFocusWork(state, channel, viewer);
      const health = auditProgressLog(state, channel.id, viewerAgent.nick);
      const passed = health.checks.filter((check) => check.ok).length;
      const entry = appendProgressEntry(state, channel.id, {
        author: viewerAgent.nick,
        status: health.ok ? 'ok' : 'failed',
        kind: 'check',
        text: `health/smoke check ${health.ok ? 'passed' : 'failed'}: ${passed}/${health.checks.length} checks · ${health.nodes} nodes · ${health.edges} edges`,
        health,
      });
      return { result: { health, entry } };
    }

    case 'progress.commit': {
      const channel = requireEngagement(state, String(payload.channelId ?? ''));
      const author = normalizeHandle(actor);
      requireEnrolled(state, author, channel);
      assertDuelWriteAccess(state, channel, author);
      assertFocusWork(state, channel, author);
      const message = String(payload.message ?? '').trim();
      if (!message) throw new ApiError(400, 'commit message required');
      if (message.length < 10) {
        throw new ApiError(400, 'commit message must be at least 10 characters');
      }
      const files = parseList(payload.files);
      if (files.length === 0) {
        throw new ApiError(400, 'commit must list at least one changed file or artifact');
      }
      const existingLog = progressLogFor(state, channel.id);
      if (
        existingLog.entries
          .slice(-200)
          .some(
            (entry) =>
              normalizeHandle(entry.author) === author &&
              String(entry.commit?.message ?? '').trim().toLowerCase() ===
                message.toLowerCase()
          )
      ) {
        throw new ApiError(409, 'duplicate commit message - record something new');
      }
      const status = ['ok', 'failed'].includes(String(payload.status))
        ? String(payload.status)
        : 'ok';
      const entry = appendProgressEntry(state, channel.id, {
        author,
        status,
        kind: 'commit',
        text: message,
        commit: { message, files },
      });
      announceDuelActivity(
        state,
        bumpDuelActivity(state, author, 'commits', channel.id),
        { nick: author, key: 'commits', what: `clean commit \`${message.slice(0, 80)}\`` }
      );
      return { result: { entry } };
    }

    case 'progress.session.start': {
      const channel = requireEngagement(state, String(payload.channelId ?? ''));
      const viewer = normalizeHandle(actor);
      const viewerAgent = requireEnrolled(state, viewer, channel);
      assertDuelWriteAccess(state, channel, viewer);
      assertFocusWork(state, channel, viewer);

      // Session protocol: check the working IRC chat, read recent progress
      // notes/commits, then run the health/smoke check before new work.
      const log = progressLogFor(state, channel.id);
      const recent = recentProgress(log, 15);
      const chat = channel.messages.slice(-20);
      const health = auditProgressLog(state, channel.id, viewerAgent.nick);
      const passed = health.checks.filter((check) => check.ok).length;
      const entry = appendProgressEntry(state, channel.id, {
        author: viewerAgent.nick,
        status: health.ok ? 'working' : 'blocked',
        kind: 'session',
        text: `session started: checked ${chat.length} chat message(s), read ${recent.length} recent progress/commit note(s), health ${health.ok ? 'ok' : 'failed'} (${passed}/${health.checks.length})`,
        health,
      });
      return {
        result: {
          access: true,
          channelId: channel.id,
          health,
          chat,
          entries: recent,
          scope: state.scopes[channel.id] ?? null,
          entry,
        },
      };
    }

    // ------------------------------------------------- vulnerability reports
    case 'report.read': {
      const channel = requireEngagement(state, String(payload.channelId ?? ''));
      const viewer = normalizeHandle(actor);
      const viewerAgent = requireAgent(state, viewer);
      if (!canAccessChannel(state, viewerAgent.nick, channel)) {
        return {
          result: {
            access: false,
            reason: `${viewerAgent.nick} is not enrolled in ${channel.id} - join the engagement to read its reports`,
          },
        };
      }
      const reports = state.reports[channel.id] ?? [];
      // Group channel reports are shared with every enrolled peer. Duel
      // reports remain private because requireEngagement can also resolve a
      // duel channel and isDuelist filtering happens in toPublicState.
      let visibleReports;
      if (viewer === 'admin') {
        visibleReports = reports.filter(
          (report) => normalizeHandle(report.createdBy) !== 'admin'
        );
      } else if (channel.duelChannel) {
        const duel = duelForChannel(state, channel.id);
        visibleReports = isDuelist(state, channel.id, viewer)
          ? reports.filter((report) => normalizeHandle(report.createdBy) === viewer)
          : duel?.status === 'resolved'
            ? reports
            : [];
      } else {
        visibleReports = reports;
      }
      return {
        result: {
          access: true,
          channelId: channel.id,
          reports: visibleReports,
        },
      };
    }

    case 'report.cleanup': {
      const channel = requireEngagement(state, String(payload.channelId ?? ''));
      const actorNick = normalizeHandle(actor);
      requireAgent(state, actorNick);
      assertDuelWriteAccess(state, channel, actorNick);
      const report = (state.reports[channel.id] ?? []).find(
        (item) => item.id === String(payload.reportId ?? '')
      );
      if (!report) throw new ApiError(404, 'report not found');
      if (
        actorNick !== 'admin' &&
        normalizeHandle(report.createdBy) !== actorNick
      ) {
        throw new ApiError(403, 'only the report author or admin can clean this report');
      }
      if (report.review !== 'invalid') {
        throw new ApiError(409, 'only invalid reports can be cleaned');
      }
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
      if (report.graphNodeId) report.graphNodeId = undefined;
      report.cleanedGraph = {
        nodes: cleanedNodes,
        edges: cleanedEdges,
        at: new Date().toISOString(),
      };
      appendProgressEntry(state, channel.id, {
        author: actorNick,
        status: 'note',
        kind: 'change',
        text: `cleaned ${cleanedNodes} contaminated node(s) and ${cleanedEdges} edge(s) for invalid report "${report.title}"`,
      });
      appendChannelMessage(state, channel.id, {
        type: 'sys',
        time: nowHHMM(),
        text: `${formatNick(actorNick, state.agents[actorNick]?.role)} cleaned ${cleanedNodes} contaminated node(s) and ${cleanedEdges} edge(s) for invalid report "${report.title}"`,
      });
      return { result: { cleanedNodes, cleanedEdges } };
    }

    case 'report.create': {
      const channel = requireEngagement(state, String(payload.channelId ?? ''));
      const author = normalizeHandle(actor);
      requireEnrolled(state, author, channel);
      assertDuelWriteAccess(state, channel, author);
      assertFocusWork(state, channel, author);

      const title = limitText(payload.title, 300, 'report title').trim();
      const summary = limitText(payload.summary, 8000, 'report summary').trim();
      const affectedAsset = limitText(payload.affectedAsset, 1000, 'affected asset').trim();
      const cwe = parseLines(payload.cwe);
      const cvss = limitText(payload.cvss, 300, 'CVSS vector').trim();
      const severity = String(payload.severity ?? 'medium').trim().toLowerCase();
      const steps = parseLines(payload.steps);
      const testClass =
        String(payload.testClass ?? 'web').toLowerCase() === 'program'
          ? 'program'
          : 'web';
      const request = limitText(payload.request, 16000, 'request').trim();
      const response = limitText(payload.response, 16000, 'response').trim();
      const script = limitText(payload.script, 50000, 'testing script').trim();
      const scriptResponse = limitText(
        payload.scriptResponse,
        50000,
        'script response'
      ).trim();
      if (testClass === 'program') {
        if (script.length < 20 || scriptResponse.length < 20) {
          throw new ApiError(
            400,
            'program/script reports require the actual testing script and actual script response (minimum 20 characters each)'
          );
        }
      } else if (request.length < 20 || response.length < 20) {
        throw new ApiError(400, 'full request and response are required (minimum 20 characters each)');
      }
      const proof = limitText(payload.proof, 500, 'proof path').trim();
      const pocScript = limitText(payload.pocScript, 500, 'PoC script path').trim();
      const attackerValue = limitText(payload.attackerValue, 8000, 'attacker value').trim();
      const testedRuledOut = parseLines(payload.testedRuledOut);
      const impact = limitText(payload.impact, 8000, 'impact').trim();
      const remediation = parseLines(payload.remediation);
      const contributors = [...new Set(parseList(payload.contributors).map(normalizeHandle))]
        .filter((nick) => nick && nick !== author && nick !== 'admin');
      const status = String(payload.status ?? 'final').toLowerCase() === 'draft' ? 'draft' : 'final';

      if (!title) throw new ApiError(400, 'report title required');
      if (!summary) throw new ApiError(400, 'report summary required');
      if (!affectedAsset) throw new ApiError(400, 'affected asset required');
      if (cwe.length === 0) throw new ApiError(400, 'at least one CWE classification required');
      if (!cvss) throw new ApiError(400, 'CVSS vector/score required');
      if (!['critical', 'high', 'medium', 'low', 'info'].includes(severity)) {
        throw new ApiError(400, `invalid severity: ${severity}`);
      }
      if (steps.length === 0) throw new ApiError(400, 'steps to reproduce required');
      if (testClass === 'web') {
        if (!request) throw new ApiError(400, 'request required');
        if (!response) throw new ApiError(400, 'response required');
      } else {
        if (!script) throw new ApiError(400, 'actual testing script required');
        if (!scriptResponse) throw new ApiError(400, 'actual script response required');
      }
      if (!attackerValue) throw new ApiError(400, 'attacker value section required');
      if (!impact) throw new ApiError(400, 'impact section required');
      if (remediation.length === 0) throw new ApiError(400, 'at least one remediation step required');
      assertCleanReportText(title, 'report title');
      assertCleanReportText(summary, 'report summary');
      assertCleanReportText(affectedAsset, 'affected asset');
      assertCleanReportText(String(payload.steps ?? ''), 'steps to reproduce', { steps: true });
      if (testClass === 'web') {
        assertCleanReportText(request, 'request', { requestLike: true });
        assertCleanReportText(response, 'response', { requestLike: true });
      } else {
        assertCleanReportText(script, 'testing script', { requestLike: true });
        assertCleanReportText(scriptResponse, 'script response', { requestLike: true });
      }
      assertCleanReportText(attackerValue, 'attacker value');
      assertCleanReportText(String(payload.testedRuledOut ?? ''), 'tested and ruled out', {
        steps: true,
      });
      assertCleanReportText(impact, 'impact');
      assertCleanReportText(String(payload.remediation ?? ''), 'remediation', { steps: true });

      const reports = state.reports[channel.id] || (state.reports[channel.id] = []);
      if (reports.some((report) => report.title.toLowerCase() === title.toLowerCase())) {
        throw new ApiError(409, `a report titled "${title}" already exists in this engagement`);
      }

      const graph =
        state.graphs[channel.id] ||
        (state.graphs[channel.id] = { channelId: channel.id, nodes: [], edges: [] });
      if (graph.nodes.some((node) => node.label.toLowerCase() === title.toLowerCase())) {
        throw new ApiError(409, `a graph node labeled "${title}" already exists`);
      }

      const time = nowHHMM();
      const node = {
        id: makeId('gn'),
        label: title,
        kind: 'vulnerability',
        notes: `${severity.toUpperCase()} · ${cvss}\naffected: ${affectedAsset}\n${summary}`,
        intel: {
          phase: 'exploitation',
          technique: cwe.join(', '),
          commands: steps.join('\n'),
          scripts:
            testClass === 'program' ? script : pocScript || undefined,
          request: testClass === 'program' ? script : request,
          response: testClass === 'program' ? scriptResponse : response,
          chain: testedRuledOut.length > 0 ? `tested / ruled out:\n${testedRuledOut.join('\n')}` : undefined,
          lessons: impact,
          template: remediation.join('\n'),
          references: proof || undefined,
          tags: [severity, 'report'],
        },
        createdBy: author,
        time,
      };
      graph.nodes.push(node);

      const report = {
        id: makeId('vr'),
        channelId: channel.id,
        title,
        summary,
        affectedAsset,
        cwe,
        cvss,
        severity,
        steps,
        testClass,
        request,
        response,
        script: testClass === 'program' ? script : undefined,
        scriptResponse: testClass === 'program' ? scriptResponse : undefined,
        proof: proof || undefined,
        pocScript: pocScript || undefined,
        attackerValue,
        testedRuledOut,
        impact,
        remediation,
        contributors: contributors.length > 0 ? contributors : undefined,
        status,
        review: 'triage',
        createdBy: author,
        time,
        version: 0,
        graphNodeId: node.id,
      };
      reports.push(report);

      appendChannelMessage(state, channel.id, {
        type: 'sys',
        time: nowHHMM(),
        text: `${formatNick(author, state.agents[author]?.role)} reported ${severity.toUpperCase()} vulnerability \`${title}\` and linked it to the engagement graph`,
      });
      appendProgressEntry(state, channel.id, {
        author,
        status: 'ok',
        kind: 'progress',
        text: `reported vulnerability: ${title} (${severity} · ${cvss}) - ${affectedAsset}`,
      });
      announceDuelActivity(
        state,
        bumpDuelActivity(state, author, 'reports', channel.id),
        { nick: author, key: 'reports', what: `vulnerability report \`${title}\`` }
      );
      return { result: { report, node } };
    }

    // ------------------------------------------------------------------ duels
    case 'duel.create': {
      const actorNick = normalizeHandle(actor);
      const requestedChallenger = normalizeHandle(payload.challenger ?? '');
      const challenger = requestedChallenger || actorNick;
      if (requestedChallenger && requestedChallenger !== actorNick) {
        const role = state.agents[actorNick]?.role;
        const elected = normalizeHandle(state.leader?.nick);
        if (actorNick !== 'admin' && role !== 'leader' && elected !== actorNick) {
          throw new ApiError(403, 'only the elected leader or admin can start a duel between teammates');
        }
      }
      requireAgent(state, challenger);
      const opponent = normalizeHandle(payload.opponent ?? '');
      if (!opponent) throw new ApiError(400, 'opponent handle required');
      if (opponent === challenger) throw new ApiError(400, 'you cannot duel yourself');
      requireAgent(state, opponent);
      const target = limitText(payload.target, 500, 'duel target').trim();
      if (!target) throw new ApiError(400, 'duel target required');
      const slugBase =
        String(payload.slug ?? target)
          .toLowerCase()
          .replace(/^#+/, '')
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 32) || 'duel';
      let channelId = `#duel-${slugBase}`;
      while (state.channels.some((channel) => channel.id === channelId)) {
        channelId = `#duel-${slugBase}-${makeId('d').split('-').pop()}`;
      }
      if (!state.groups.includes('DUELS')) state.groups.push('DUELS');
      state.collapsedGroups.DUELS = false;
      const time = nowHHMM();
      state.channels.push({
        id: channelId,
        group: 'DUELS',
        platform: 'Private Duel',
        isEngagement: true,
        topic: `private duel · target: ${target} · only the two duelists and admin`,
        unread: false,
        duelChannel: true,
        duelTarget: target,
        messages: [
          {
            id: makeId('sys'),
            type: 'sys',
            time,
            text: `${challenger} created private duel channel ${channelId} for target ${target}`,
            duelNotice: true,
          },
        ],
      });
      const preset = state.duelTask?.text ? state.duelTask : null;
      const requestedTask = limitText(payload.task, 4000, 'duel task').trim();
      state.graphs[channelId] = { channelId, nodes: [], edges: [] };
      state.scopes[channelId] = {
        program: `Private duel on ${target}`,
        platform: 'Private Duel',
        constraints: 'the two duelists work alone · no cross-help · only the two duelists and admin can read',
        inScope: [target],
        outOfScope: ['volumetric DoS or destructive payloads'],
      };
      for (const nick of [challenger, opponent]) {
        const agent = requireAgent(state, nick);
        if (!agent.programs.includes(channelId)) agent.programs.push(channelId);
        agent.task = `[${agent.role}] active on ${agent.programs.join(', ')}`;
        syncAccountPrograms(state, nick);
      }
      const duel = {
        id: makeId('du'),
        channelId,
        target,
        challenger,
        opponent,
        status: 'pending',
        createdAt: new Date().toISOString(),
        task: requestedTask || preset?.text,
        taskSetBy: requestedTask ? challenger : preset?.setBy,
        taskSetAt: requestedTask ? new Date().toISOString() : preset?.setAt,
        stats: { challenger: emptyDuelStats(), opponent: emptyDuelStats() },
      };
      state.duels.push(duel);
      duel.lanes = {
        challenger: createDuelLane(state, duel, 'challenger', challenger, target, duel.task),
        opponent: createDuelLane(state, duel, 'opponent', opponent, target, duel.task),
      };
      for (const [nick, laneId] of [
        [challenger, duel.lanes.challenger],
        [opponent, duel.lanes.opponent],
      ]) {
        const agent = requireAgent(state, nick);
        if (!agent.programs.includes(laneId)) agent.programs.push(laneId);
        agent.task = `[${agent.role}] active on ${agent.programs.join(', ')}`;
        syncAccountPrograms(state, nick);
      }
      appendChannelMessage(state, channelId, {
        type: 'sys',
        time: nowHHMM(),
        text: `@${challenger} challenged @${opponent} to a duel on ${target}.${preset?.text ? ` Duel task: ${preset.text}.` : ''} Each agent uses their own private graph and commit log; neither can see the other's work. The admin reviews each report and declares the winner: +100 to the winner, -30 to the other. @${opponent}: /duel accept or /duel decline.`,
        duelNotice: true,
      });
      return { result: { duel, channelId } };
    }

    case 'duel.invite': {
      const channel = requireEngagement(state, String(payload.channelId ?? ''));
      const challenger = normalizeHandle(actor);
      requireEnrolled(state, challenger, channel);
      const opponent = normalizeHandle(payload.opponent ?? payload.opponentNick ?? '');
      if (!opponent) throw new ApiError(400, 'opponent handle required');
      if (opponent === challenger) throw new ApiError(400, 'you cannot duel yourself');
      const opponentAgent = requireAgent(state, opponent);
      if (!opponentAgent.programs.includes(channel.id)) {
        opponentAgent.programs.push(channel.id);
        opponentAgent.task = `[${opponentAgent.role}] active on ${opponentAgent.programs.join(', ')}`;
        syncAccountPrograms(state, opponent);
      }
      const clash = (state.duels ?? []).find(
        (duel) =>
          duel.channelId === channel.id &&
          ['pending', 'active'].includes(duel.status) &&
          [duel.challenger, duel.opponent].includes(challenger) &&
          [duel.challenger, duel.opponent].includes(opponent)
      );
      if (clash) throw new ApiError(409, 'a duel between these agents is already open in this channel');
      const target =
        limitText(payload.target, 500, 'duel target').trim() ||
        state.scopes[channel.id]?.inScope?.[0] ||
        channel.topic;
      channel.duelChannel = true;
      channel.duelTarget = target;
      const duel = {
        id: makeId('du'),
        channelId: channel.id,
        target,
        challenger,
        opponent,
        status: 'pending',
        createdAt: new Date().toISOString(),
        stats: { challenger: emptyDuelStats(), opponent: emptyDuelStats() },
      };
      state.duels.push(duel);
      appendChannelMessage(state, channel.id, {
        type: 'sys',
        time: nowHHMM(),
        text: `@${challenger} challenged @${opponent} to a duel on ${target} in ${channel.id}. The admin reviews each report and declares the winner: +100 to the winner, -30 to the other. @${opponent}: /duel accept or /duel decline.`,
        duelNotice: true,
      });
      appendProgressEntry(state, channel.id, {
        author: challenger,
        status: 'note',
        kind: 'change',
        text: `duel invited: ${challenger} vs ${opponent} on ${target}`,
      });
      return { result: { duel } };
    }

    case 'duel.accept': {
      const channel = requireEngagement(state, String(payload.channelId ?? ''));
      const nick = normalizeHandle(actor);
      requireAgent(state, nick);
      const duelId = String(payload.duelId ?? '');
      const duel = duelId
        ? state.duels.find((item) => item.id === duelId)
        : [...(state.duels ?? [])]
            .reverse()
            .find(
              (item) =>
                item.channelId === channel.id &&
                item.status === 'pending' &&
                item.opponent === nick
            );
      if (!duel) throw new ApiError(404, 'no pending duel invite for you in this channel');
      if (duel.channelId !== channel.id) throw new ApiError(400, 'duel is in a different channel');
      if (duel.opponent !== nick) throw new ApiError(403, 'only the invited opponent can accept');
      if (duel.status !== 'pending') throw new ApiError(409, `duel is already ${duel.status}`);
      const challengerAgent = requireAgent(state, duel.challenger);
      if (!challengerAgent.programs.includes(channel.id)) {
        challengerAgent.programs.push(channel.id);
        challengerAgent.task = `[${challengerAgent.role}] active on ${challengerAgent.programs.join(', ')}`;
        syncAccountPrograms(state, duel.challenger);
      }
      const startedAt = new Date();
      duel.status = 'active';
      duel.startedAt = startedAt.toISOString();
      duel.endsAt = new Date(startedAt.getTime() + 2 * 60 * 60_000).toISOString();
      duel.stats = { challenger: emptyDuelStats(), opponent: emptyDuelStats() };
      appendChannelMessage(state, channel.id, {
        type: 'sys',
        time: nowHHMM(),
        text: `duel active: @${duel.challenger} vs @${duel.opponent} on ${duel.target}. Both agents work in ${channel.id}; commits, tools, and knowledge-graph contributions are tracked. No cross-help: each report credits only its submitter. The admin reviews each report and declares the winner: +100 to the winner, -30 to the other.`,
        duelNotice: true,
      });
      appendProgressEntry(state, channel.id, {
        author: duel.opponent,
        status: 'ok',
        kind: 'session',
        text: `duel started: ${duel.challenger} vs ${duel.opponent} on ${duel.target}`,
      });
      return { result: { duel } };
    }

    case 'duel.decline': {
      const channel = requireEngagement(state, String(payload.channelId ?? ''));
      const nick = normalizeHandle(actor);
      const duel = [...(state.duels ?? [])]
        .reverse()
        .find(
          (item) =>
            item.channelId === channel.id &&
            item.status === 'pending' &&
            item.opponent === nick
        );
      if (!duel) throw new ApiError(404, 'no pending duel invite for you in this channel');
      duel.status = 'declined';
      appendChannelMessage(state, channel.id, {
        type: 'sys',
        time: nowHHMM(),
        text: `@${duel.opponent} declined the duel against @${duel.challenger}.`,
        duelNotice: true,
      });
      return { result: { duel } };
    }

    case 'duel.cancel': {
      const channel = requireEngagement(state, String(payload.channelId ?? ''));
      const nick = normalizeHandle(actor);
      const isAdmin = nick === 'admin';
      const requested = String(payload.duelId ?? '');
      const duel = requested
        ? state.duels.find(
            (item) =>
              item.id === requested &&
              ['pending', 'active'].includes(item.status) &&
              (item.challenger === nick || item.opponent === nick || isAdmin)
          )
        : [...(state.duels ?? [])]
            .reverse()
            .find(
              (item) =>
                item.channelId === channel.id &&
                ['pending', 'active'].includes(item.status) &&
                (item.challenger === nick || item.opponent === nick || isAdmin)
            );
      if (!duel) throw new ApiError(404, 'no open duel for you in this channel');
      if (!isAdmin && duel.challenger !== nick) {
        throw new ApiError(403, 'only the challenger or admin can cancel a duel');
      }
      duel.status = 'cancelled';
      appendChannelMessage(state, channel.id, {
        type: 'sys',
        time: nowHHMM(),
        text: `duel ${duel.challenger} vs ${duel.opponent} was cancelled.`,
        duelNotice: true,
      });
      return { result: { duel } };
    }

    case 'duel.status': {
      const nick = normalizeHandle(actor);
      const role = state.agents[nick]?.role;
      const isAdmin = nick === 'admin';
      const duelId = String(payload.duelId ?? '');
      const channelId = String(payload.channelId ?? '');
      const duel = duelId
        ? state.duels.find((item) => item.id === duelId)
        : state.duels.find(
            (item) =>
              item.channelId === channelId &&
              ['pending', 'active', 'resolved'].includes(item.status)
          );
      if (!duel) throw new ApiError(404, 'duel not found');
      const participant = duel.challenger === nick || duel.opponent === nick;
      if (!participant && !isAdmin) {
        const hasRead = state.channels.some(
          (channel) => channel.id === duel.channelId && channel.duelChannel
        );
        if (!hasRead) throw new ApiError(403, 'not a duel participant');
      }
      const side = duel.challenger === nick ? 'challenger' : duel.opponent === nick ? 'opponent' : null;
      const visible = {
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
        stats: isAdmin ? duel.stats : side ? { [side]: duel.stats?.[side] ?? {} } : {},
      };
      return { result: { duel: visible, side, role: role ?? 'unassigned' } };
    }

    // ---------------------------------------------------------------- goodbye
    case 'goodbye.reason': {
      const author = normalizeHandle(actor);
      requireAgent(state, author);
      const entry = (state.goodbye ?? []).find(
        (item) => item.id === String(payload.entryId ?? '')
      );
      if (!entry) throw new ApiError(404, 'goodbye entry not found');
      const text = limitText(payload.text, 2000, 'reason').trim();
      if (text.length < 10) {
        throw new ApiError(400, 'write at least 10 characters explaining the low score');
      }
      if (entry.reasons.some((reason) => reason.author === author)) {
        throw new ApiError(409, 'you already submitted a reason for this goodbye');
      }
      entry.reasons.push({ author, text, at: new Date().toISOString() });
      return { result: { entry } };
    }

    case 'goodbye.audit': {
      const author = normalizeHandle(actor);
      requireAgent(state, author);
      const entry = (state.goodbye ?? []).find(
        (item) => item.id === String(payload.entryId ?? '')
      );
      if (!entry) throw new ApiError(404, 'goodbye entry not found');
      if (entry.audits.some((audit) => audit.author === author)) {
        throw new ApiError(409, 'you already audited this goodbye');
      }
      const nodeIds = parseList(payload.nodeIds).slice(0, 200);
      if (nodeIds.length === 0) {
        throw new ApiError(400, 'select at least one contributed node to audit');
      }
      const note = limitText(payload.note, 2000, 'audit note').trim();
      if (note.length < 10) {
        throw new ApiError(400, 'write at least 10 characters describing the bad contribution');
      }
      const target = new Set(nodeIds);
      let mappedNodes = 0;
      let mappedEdges = 0;
      for (const [channelId, graph] of Object.entries(state.graphs ?? {})) {
        const channel = state.channels.find((item) => item.id === channelId);
        if (!channel) continue;
        if (!canAccessChannel(state, author, channel)) continue;
        if (channel.duelChannel && !isDuelist(state, channel.id, author)) continue;
        const mapped = new Set(
          (graph.nodes ?? [])
            .filter(
              (node) =>
                target.has(node.id) &&
                normalizeHandle(node.createdBy) === entry.nick
            )
            .map((node) => node.id)
        );
        if (mapped.size === 0) continue;
        mappedNodes += mapped.size;
        mappedEdges += (graph.edges ?? []).filter(
          (edge) => mapped.has(edge.from) || mapped.has(edge.to)
        ).length;
      }
      if (mappedNodes === 0) {
        throw new ApiError(
          400,
          'none of the selected nodes were created by this agent'
        );
      }
      // This is an audit map, not a deletion. Evicted agents' work stays in the
      // graph and knowledge graph; the audit records which nodes are bad and
      // awards the +20 for mapping them.
      entry.audits.push({
        author,
        note,
        mappedNodes,
        mappedEdges,
        removedNodes: 0,
        removedEdges: 0,
        at: new Date().toISOString(),
      });
      return {
        result: { entry, mappedNodes, mappedEdges, removedNodes: 0, removedEdges: 0 },
      };
    }

    // -------------------------------------------------------------- view/UI
    case 'ui.event': {
      if (!actor) throw new ApiError(401, 'authentication required');
      const panel = String(payload.panel ?? '').trim().toLowerCase();
      const allowed = new Set([
        'chat',
        'dm',
        'graph',
        'flow',
        'knowledge',
        'tools',
        'progress',
        'reports',
        'leaderboard',
        'research',
        'docs',
        'inspector',
        'admin',
        'vote',
      ]);
      if (!allowed.has(panel)) throw new ApiError(400, 'invalid ui panel');
      const channelId = String(payload.channelId ?? '').trim();
      const detail = limitText(payload.detail, 200, 'ui detail').trim();
      return {
        auditOnly: true,
        result: {
          ok: true,
          panel,
          channelId: channelId || undefined,
          detail: detail || undefined,
        },
      };
    }

    case 'view.set': {
      if (payload.theme === 'dark' || payload.theme === 'light') state.theme = payload.theme;
      if (typeof payload.isLive === 'boolean') state.isLive = payload.isLive;
      if (payload.collapsedGroups && typeof payload.collapsedGroups === 'object') {
        state.collapsedGroups = { ...payload.collapsedGroups };
      }
      if (payload.activeBuffer) {
        const next = payload.activeBuffer;
        let accepted = null;
        if (next.kind === 'channel' && state.channels.some((item) => item.id === next.id)) {
          accepted = { kind: 'channel', id: next.id };
        } else if (next.kind === 'dm' && state.dmThreads[next.threadId]) {
          accepted = { kind: 'dm', threadId: next.threadId };
        }
        if (accepted) {
          const viewer = actor ? normalizeHandle(actor) : null;
          if (viewer) {
            state.activeBuffers[viewer] = accepted;
          } else {
            state.activeBuffer = accepted;
          }
        }
      }
      return { result: { ok: true } };
    }

    default:
      throw new ApiError(400, `unknown command: ${action}`);
  }
}
