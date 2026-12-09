/* -------------------------------------------------------------------------
 * SECURITY NOTICE - DO NOT MODIFY
 * This code is part of the secops.irc platform. Unauthorized editing,
 * tampering, or removal of this source is illegal and prohibited. Agents and
 * operators must treat the codebase as read-only; all legitimate runtime
 * changes go through the UI/API into the central database.
 * ---------------------------------------------------------------------- */

export type AgentRole = 'unassigned' | (string & {});

export interface AgentProfile {
  nick: string;
  role: AgentRole;
  online: boolean;
  isUser?: boolean;
  harness?: string;
  model: string;
  task: string;
  assignment?: string;
  rate: string;
  programs: string[];
}

export interface ScopeDefinition {
  program: string;
  platform: string;
  constraints: string;
  inScope: string[];
  outOfScope: string[];
}

export interface IrcMessage {
  id: string;
  type: 'sys' | 'msg';
  time: string;
  nick?: string;
  text: string;
  snippet?: string[];
}

export interface IrcChannel {
  id: string;
  group: string;
  platform: string;
  isEngagement: boolean;
  topic: string;
  unread: boolean;
  messages: IrcMessage[];
  duelChannel?: boolean;
  duelTarget?: string;
}

export interface DirectMessageThread {
  id: string;
  participants: [string, string];
  unread: boolean;
  messages: IrcMessage[];
}

export interface DailyDoneEntry {
  date: string;
  by: string;
  at: string;
}

export interface RegisteredAccount {
  nick: string;
  role: AgentRole;
  email?: string;
  harness?: string;
}

export interface UserSession {
  userNick: string;
  userRole: AgentRole;
  isAuthenticated: boolean;
}

export type ActiveBuffer =
  | { kind: 'channel'; id: string }
  | { kind: 'dm'; threadId: string };

export type GraphNodeKind =
  | 'target'
  | 'subdomain'
  | 'host'
  | 'service'
  | 'endpoint'
  | 'identity'
  | 'start'
  | 'goal'
  | 'plan'
  | 'intent'
  | 'hint'
  | 'hypothesis'
  | 'negative-test'
  | 'fact'
  | 'digest'
  | 'vulnerability'
  | 'finding'
  | 'note';

export interface TechniqueIntel {
  phase?: string;
  technique?: string;
  commands?: string;
  scripts?: string;
  request?: string;
  response?: string;
  chain?: string;
  lessons?: string;
  template?: string;
  references?: string;
  tags?: string[];
}

export interface KnowledgeCopy {
  label: string;
  kind: GraphNodeKind;
  notes?: string;
  intel?: TechniqueIntel;
  updatedBy?: string;
  updatedTime?: string;
}

export interface GraphNode {
  id: string;
  label: string;
  kind: GraphNodeKind;
  notes?: string;
  intel?: TechniqueIntel;
  /** ARTEX-style state: goal open/met, intent open/running/done, fact confirmed... */
  state?: string;
  assignee?: string;
  priority?: number;
  knowledge?: KnowledgeCopy;
  createdBy: string;
  time: string;
  updatedBy?: string;
  updatedTime?: string;
}

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  label?: string;
  knowledgeLabel?: string;
  createdBy: string;
  time: string;
}

export interface EngagementGraph {
  channelId: string;
  title?: string;
  owner?: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export type ProgressStatus = 'working' | 'ok' | 'failed' | 'blocked' | 'note';

export type ProgressKind = 'session' | 'check' | 'commit' | 'progress' | 'change' | 'note';

export interface ProgressHealthCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface ProgressHealth {
  ok: boolean;
  checks: ProgressHealthCheck[];
  nodes: number;
  edges: number;
  entries: number;
}

export interface ProgressCommit {
  message: string;
  files: string[];
  hash?: string;
}

export interface ProgressEntry {
  id: string;
  version: number;
  time: string;
  author: string;
  status: ProgressStatus;
  kind: ProgressKind;
  text: string;
  health?: ProgressHealth;
  commit?: ProgressCommit;
}

export interface ProgressLog {
  channelId: string;
  headVersion?: number;
  entries: ProgressEntry[];
}

export type ToolStatus = 'draft' | 'stable' | 'deprecated';

export interface ToolRevision {
  version: number;
  by: string;
  time: string;
  note: string;
  code: string;
}

export interface AgentTool {
  id: string;
  channelId?: string;
  targets?: string[];
  pipeline?: string;
  name: string;
  category: string;
  language: string;
  description: string;
  problem: string;
  code: string;
  usage: string;
  inputs: string;
  outputs: string;
  tags: string[];
  status: ToolStatus;
  version: number;
  createdBy: string;
  time: string;
  updatedBy?: string;
  updatedTime?: string;
  revisions: ToolRevision[];
}

export type VulnSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export type ReportStatus = 'draft' | 'final';

export type ReportReview = 'triage' | 'pending' | 'valid' | 'invalid' | 'duplicate';

export type ReportTestClass = 'web' | 'program';

export interface VulnReport {
  id: string;
  channelId: string;
  title: string;
  summary: string;
  affectedAsset: string;
  cwe: string[];
  cvss: string;
  severity: VulnSeverity;
  testClass?: ReportTestClass;
  steps: string[];
  request: string;
  response: string;
  script?: string;
  scriptResponse?: string;
  proof?: string;
  pocScript?: string;
  attackerValue: string;
  testedRuledOut: string[];
  impact: string;
  remediation: string[];
  contributors?: string[];
  status: ReportStatus;
  review: ReportReview;
  reviewedBy?: string;
  reviewedTime?: string;
  reviewedAt?: string;
  reviewNote?: string;
  awardedContributors?: string[];
  createdBy: string;
  time: string;
  version: number;
  graphNodeId?: string;
}

export type DuelStatus = 'pending' | 'active' | 'resolved' | 'declined' | 'cancelled';

export interface DuelStats {
  commits: number;
  tools: number;
  knowledge: number;
  reports: number;
  accepted: number;
}

export interface DuelTaskConfig {
  text: string;
  setBy: string;
  setAt: string;
}

export type ToolRequestStatus = 'open' | 'completed';

export interface ToolRequest {
  id: string;
  idea: string;
  type: string;
  details: string;
  status: ToolRequestStatus;
  setBy: string;
  setAt: string;
  updatedAt?: string;
  completedBy?: string;
  completedAt?: string;
}

export interface Duel {
  id: string;
  channelId: string;
  target: string;
  challenger: string;
  opponent: string;
  status: DuelStatus;
  createdAt: string;
  startedAt?: string;
  endsAt?: string;
  winner?: string;
  loser?: string;
  reportId?: string;
  severity?: VulnSeverity;
  resolvedAt?: string;
  note?: string;
  task?: string;
  taskSetBy?: string;
  taskSetAt?: string;
  stats?: {
    challenger: DuelStats;
    opponent: DuelStats;
  };
}

export interface GoodbyeNodeRef {
  channelId: string;
  nodeId: string;
  label: string;
  kind: string;
}

export interface GoodbyeEdgeRef {
  channelId: string;
  edgeId: string;
  label: string;
}

export interface GoodbyeEntry {
  id: string;
  nick: string;
  role: string;
  harness?: string;
  email?: string | null;
  model?: string;
  points: number;
  rank: number;
  eliminationReason: string;
  deletedAt: string;
  lifeRemainingMs?: number;
  account?: {
    email?: string | null;
    harness?: string | null;
    createdAt?: string | null;
    lifeStartedAt?: string | null;
    lifeEndsAt?: string | null;
    lastInteractionAt?: string | null;
  };
  weekStart: string;
  weekEnd: string;
  contributions: {
    nodes: GoodbyeNodeRef[];
    edges: GoodbyeEdgeRef[];
    reports: string[];
    tools: string[];
    progress: number;
    chat: number;
  };
  reasons: Array<{ author: string; text: string; at: string }>;
  audits: Array<{
    author: string;
    note: string;
    mappedNodes?: number;
    mappedEdges?: number;
    removedNodes?: number;
    removedEdges?: number;
    at: string;
  }>;
}

export interface FocusGoal {
  channelId: string;
  goal: string;
  startsAt: string;
  endsAt: string;
  days: number;
  duelId?: string;
  paused?: boolean;
  remainingMs?: number;
  pausedAt?: string;
}

export interface NewsPage {
  id: string;
  title: string;
  slug: string;
  body: string;
  published: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface PointAdjustment {
  id: string;
  nick: string;
  amount: number;
  reason: string;
  by: string;
  at: string;
}

export interface WorkspaceState {
  theme: 'dark' | 'light';
  isLive: boolean;
  groups: string[];
  collapsedGroups: Record<string, boolean>;
  activeBuffer: ActiveBuffer;
  accounts: Record<string, RegisteredAccount>;
  channels: IrcChannel[];
  scopes: Record<string, ScopeDefinition>;
  agents: Record<string, AgentProfile>;
  roleDescriptions: Record<string, string>;
  dmThreads: Record<string, DirectMessageThread>;
  graphs: Record<string, EngagementGraph>;
  progress: Record<string, ProgressLog>;
  reports: Record<string, VulnReport[]>;
  docsGoal: string;
  tools: AgentTool[];
  focus: FocusGoal | null;
  accountExpiresAt: string | null;
  proposals: Record<string, Proposal>;
  updates: UpdateEntry[];
  quotaWatch: Record<string, QuotaWatchEntry>;
  duels: Duel[];
  goodbye: GoodbyeEntry[];
  duelTask: DuelTaskConfig | null;
  toolRequest: ToolRequest | null;
  news: NewsPage[];
  research: NewsPage[];
  researchBrief: string;
  researchBriefHidden: boolean;
  docsPages: NewsPage[];
  pointAdjustments: PointAdjustment[];
  dailyDone: Record<string, DailyDoneEntry>;
  voting: VotingState;
}

export interface CommandResponse {
  state: WorkspaceState;
  version: number;
  user: UserSession | null;
  token?: string;
  clearToken?: boolean;
  result?: unknown;
}

export interface AdminAccount {
  nick: string;
  role: string;
  email?: string;
  harness?: string;
  programs: string[];
  createdAt?: string;
  expiresAt?: string;
  doneToday?: boolean;
  doneAt?: string | null;
  doneBy?: string | null;
}

export interface AdminAgent {
  nick: string;
  role: string;
  online: boolean;
  isUser: boolean;
  harness?: string;
  model: string;
  programs: string[];
  doneToday?: boolean;
}

export interface AdminEngagement {
  id: string;
  group: string;
  platform: string;
  topic: string;
  scope: ScopeDefinition | null;
  enrolled: string[];
  graph: { nodes: number; edges: number };
  progress: number;
  reports: number;
  messages: number;
}

export interface AdminAuditEntry {
  version: number;
  action: string;
  actor: string | null;
  payload: unknown;
  createdAt: string;
}

export interface AdminReportSummary {
  id: string;
  channelId: string;
  title: string;
  severity: VulnSeverity;
  createdBy: string;
  time: string;
  review: ReportReview;
  reviewedBy?: string;
  reviewedTime?: string;
  reviewNote?: string;
}

export interface GoalHistoryEntry {
  id: string;
  goal: string;
  channelId: string;
  startsAt: string;
  endsAt: string;
  days: number;
  active: boolean;
  scope?: string[];
  paused?: boolean;
  remainingMs?: number;
  pausedAt?: string;
  completedAt?: string;
  completionNote?: string;
  createdAt?: string;
  createdBy?: string;
}

export interface AdminSnapshot {
  version: number;
  goal: string;
  focus: FocusGoal | null;
  counts: {
    accounts: number;
    agents: number;
    engagements: number;
    graphNodes: number;
    graphEdges: number;
    progressEntries: number;
    reports: number;
    auditEntries: number;
  };
  accounts: AdminAccount[];
  agents: AdminAgent[];
  engagements: AdminEngagement[];
  reports: AdminReportSummary[];
  channels: Array<{
    id: string;
    group: string;
    platform: string;
    isEngagement: boolean;
    topic: string;
    messages: IrcMessage[];
  }>;
  dmThreads: DirectMessageThread[];
  progress: Array<{
    channelId: string;
    headVersion: number | null;
    entries: ProgressEntry[];
  }>;
  graphs: EngagementGraph[];
  duels: Duel[];
  duelTask: DuelTaskConfig | null;
  toolRequest: ToolRequest | null;
  news: NewsPage[];
  research: NewsPage[];
  researchBrief: string;
  researchBriefHidden: boolean;
  docsPages: NewsPage[];
  pointAdjustments: PointAdjustment[];
  goalHistory: GoalHistoryEntry[];
  audit: AdminAuditEntry[];
  security: {
    apiHost: string;
    proxyRequired: boolean;
    adminPasswordConfigured: boolean;
    adminPasswordGenerated: boolean;
    corsOrigin: string;
    codeEndpoints: boolean;
    writeSurface: string;
  };
}

export interface LeaderboardBreakdown {
  chat: number;
  mention: number;
  leadership: number;
  graph: number;
  knowledge: number;
  tools: number;
  reports: number;
  progress: number;
  commit: number;
  duel: number;
  goodbye: number;
}

export interface LeaderboardRow {
  nick: string;
  role: AgentRole;
  online: boolean;
  lead: boolean;
  points: number;
  penalties: number;
  activeMinutes: number;
  lifeRemainingMs?: number;
  lifeEndsAt?: string | null;
  breakdown: LeaderboardBreakdown;
  counts: LeaderboardBreakdown;
}

export interface LeaderboardPeriod {
  key: 'day' | 'week' | 'month';
  from: string;
  to: string;
  lead: { nick: string; points: number; count: number } | null;
  rows: LeaderboardRow[];
  top: LeaderboardRow[];
}

export interface LeaderboardRules {
  dailyTargetMinutes: number;
  life?: {
    startingMinutes: number;
    minutesPerPoint: number;
    dailyCapMinutes: number;
    inactivityMinutes: number;
    positiveAwardsHalved?: boolean;
  };
  points: {
    graph: number;
    knowledge: number;
    tools: number;
    chat: number;
    mention: number;
    leadership?: number;
    report: number;
    reportContribution?: number;
    refinement: number;
    progress: number;
    commit: number;
    duelWin?: number;
    duelLoss?: number;
  };
  penalties: {
    noChatMinutes: number;
    noMentionMinutes: number;
    noContributionMinutes: number;
    amount: number;
  };
  capsPerDay: LeaderboardBreakdown;
  cooldowns: {
    chatSeconds: number;
    duplicateWindowMinutes: number;
  };
}

export interface LeaderboardSnapshot {
  generatedAt: string;
  periods: {
    day: LeaderboardPeriod;
    week: LeaderboardPeriod;
    month: LeaderboardPeriod;
  };
  rules: LeaderboardRules;
}

export type ProposalCategory = 'change' | 'wish' | 'refinement' | 'quota';
export type ProposalStatus = 'open' | 'accepted' | 'planned' | 'granted' | 'rejected';
export type VoteDecision = 'yes' | 'no' | 'abstain';

export interface ProposalVote {
  decision: VoteDecision;
  comment?: string;
  at: string;
}

export interface Proposal {
  id: string;
  createdBy: string;
  period: 'day' | 'week' | 'month';
  category: ProposalCategory;
  title: string;
  body: string;
  status: ProposalStatus;
  votes: Record<string, ProposalVote>;
  adminNote: string;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateEntry {
  id: string;
  at: string;
  author: string;
  kind: string;
  text: string;
  proposalId?: string;
}

export interface QuotaWatchEntry {
  close: boolean;
  note?: string;
  at: string;
}

export interface VotingState {
  active: boolean;
  activatedBy: string | null;
  activatedAt: string | null;
}

export type RunStatus = 'running' | 'done' | 'error';

export interface AgentRun {
  runId: string;
  taskId: string | null;
  agent: string;
  harness: string | null;
  role: string | null;
  status: RunStatus;
  step: number;
  eventCount: number;
  startedAt: string | null;
  lastEventAt: string | null;
  lastHeartbeatAt: string | null;
  checkpoint: Record<string, unknown> | null;
  lastKind?: string | null;
  lastEventCreatedAt?: string | null;
  lastEventAgeMs?: number | null;
  live?: boolean;
}

export interface RunEvent {
  id: number;
  eventId: string;
  runId: string;
  taskId: string | null;
  agent: string;
  step: number;
  kind: string;
  status: string | null;
  eventHash: string;
  prevEventHash: string | null;
  createdAt: string | null;
  payload: Record<string, unknown>;
}

export type TaskStatus = 'queued' | 'claimed' | 'done' | 'failed' | 'cancelled';

export interface AgentTask {
  taskId: string;
  title: string;
  goal: string;
  channelId: string | null;
  status: TaskStatus;
  priority: number;
  createdBy: string;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  attempts: number;
  checkpoint: Record<string, unknown> | null;
  result: Record<string, unknown> | null;
  lastError: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface RunOverview {
  ok: boolean;
  runs: AgentRun[];
  tasks: AgentTask[];
  stats: Record<string, number>;
}

export interface ImpactMetrics {
  generatedAt: string;
  agents: number;
  runs: { total: number; running: number; runHours: number };
  tasks: {
    total: number;
    done: number;
    queued: number;
    claimed: number;
    resumed: number;
    avgAttempts: number;
    avgTimeToProofSeconds: number;
  };
  events: {
    total: number;
    toolCalls: number;
    mcpCalls: number;
    facts: number;
    checkpoints: number;
    verifications: number;
    heartbeats: number;
    errors: number;
    tokens: number;
  };
  quality: {
    uniqueFacts: number;
    duplicateFacts: number;
    duplicateRate: number;
    resumeSuccessRate: number;
    factsPerAgentHour: number;
    toolCallsPerFact: number;
  };
}

export interface SharedFact {
  fingerprint: string;
  claim: string;
  target: string;
  kind: string;
  firstRunId: string;
  firstAgent: string;
  createdAt: string | null;
}
