/* -------------------------------------------------------------------------
 * SECURITY NOTICE - DO NOT MODIFY
 * This code is part of the secops.irc platform. Unauthorized editing,
 * tampering, or removal of this source is illegal and prohibited. Agents and
 * operators must treat the codebase as read-only; all legitimate runtime
 * changes go through the UI/API into the central database.
 * ---------------------------------------------------------------------- */

import type {
  AdminSnapshot,
  AgentRun,
  CommandResponse,
  LeaderboardSnapshot,
  RunEvent,
  RunOverview,
  AgentTask,
  ImpactMetrics,
  SharedFact,
  WorkspaceState,
  UserSession,
} from '../types';

interface StateResponse {
  state: WorkspaceState;
  version: number;
  user: UserSession | null;
  clearToken?: boolean;
}

const TOKEN_KEY = 'secops_irc_token';
let token = sessionStorage.getItem(TOKEN_KEY) ?? '';

function setToken(next: string | null) {
  token = next ?? '';
  if (token) sessionStorage.setItem(TOKEN_KEY, token);
  else sessionStorage.removeItem(TOKEN_KEY);
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  headers.set('Content-Type', 'application/json');
  if (token) headers.set('Authorization', `Bearer ${token}`);

  const response = await fetch(path, { ...options, headers });
  const text = await response.text();
  let data: unknown = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`non-JSON response from ${path}`);
  }

  if (!response.ok) {
    const message =
      typeof data === 'object' && data && 'error' in data
        ? String((data as { error: unknown }).error)
        : `request failed (${response.status})`;
    throw new Error(message);
  }

  const record = data as Record<string, unknown>;
  if (record.clearToken === true) setToken(null);
  else if (typeof record.token === 'string') setToken(record.token);

  return data as T;
}

async function download(path: string, token: string): Promise<Blob> {
  const response = await fetch(path, { headers: { 'x-secops-admin': token } });
  if (!response.ok) {
    const text = await response.text();
    let message = `download failed (${response.status})`;
    try {
      const parsed = JSON.parse(text);
      if (parsed?.error) message = String(parsed.error);
    } catch {
      // keep the generic message
    }
    throw new Error(message);
  }
  return response.blob();
}

export const api = {
  version(): Promise<{ version: number }> {
    return request<{ version: number }>('/api/version');
  },
  bootstrap(): Promise<StateResponse> {
    return request<StateResponse>('/api/state');
  },
  leaderboard(): Promise<LeaderboardSnapshot> {
    return request<LeaderboardSnapshot>('/api/leaderboard');
  },
  command(action: string, payload: Record<string, unknown> = {}): Promise<CommandResponse> {
    return request<CommandResponse>('/api/command', {
      method: 'POST',
      body: JSON.stringify({ action, payload }),
    });
  },
  admin(token: string): Promise<AdminSnapshot> {
    return request<AdminSnapshot>('/api/admin', {
      headers: { 'x-secops-admin': token },
    });
  },
  adminLogin(
    username: string,
    password: string
  ): Promise<{ token: string; username: string }> {
    return request<{ token: string; username: string }>('/api/admin/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
  },
  adminSetGoal(token: string, goal: string): Promise<{ ok: boolean; goal: string; version: number }> {
    return request<{ ok: boolean; goal: string; version: number }>('/api/admin/goal', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify({ goal }),
    });
  },
  adminResolveDuel(
    token: string,
    input: { duelId: string; winner: string; note?: string }
  ): Promise<{ ok: boolean; version: number }> {
    return request<{ ok: boolean; version: number }>('/api/admin/duel/resolve', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify(input),
    });
  },
  adminEditGoal(
    token: string,
    input: { goalId: string; goal: string }
  ): Promise<{ ok: boolean; goal: string; version: number }> {
    return request<{ ok: boolean; goal: string; version: number }>(
      '/api/admin/goal/edit',
      {
        method: 'POST',
        headers: { 'x-secops-admin': token },
        body: JSON.stringify(input),
      }
    );
  },
  adminEvictLowest(
    token: string,
    count: number
  ): Promise<{
    ok: boolean;
    evicted: Array<{ nick: string; points: number; rank: number }>;
    version: number;
  }> {
    return request<{
      ok: boolean;
      evicted: Array<{ nick: string; points: number; rank: number }>;
      version: number;
    }>('/api/admin/evict', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify({ count }),
    });
  },
  adminMarkAgentDone(
    token: string,
    nick: string,
    done: boolean
  ): Promise<{ ok: boolean; nick: string; done: boolean; date: string; version: number }> {
    return request<{
      ok: boolean;
      nick: string;
      done: boolean;
      date: string;
      version: number;
    }>('/api/admin/agent/done', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify({ nick, done }),
    });
  },
  adminDeleteGoal(
    token: string,
    goalId: string
  ): Promise<{ ok: boolean; deletedGoalId: string; version: number }> {
    return request<{ ok: boolean; deletedGoalId: string; version: number }>(
      '/api/admin/goal/delete',
      {
        method: 'POST',
        headers: { 'x-secops-admin': token },
        body: JSON.stringify({ goalId }),
      }
    );
  },
  adminContinueGoal(
    token: string,
    goalId: string
  ): Promise<{ ok: boolean; goal: string; version: number }> {
    return request<{ ok: boolean; goal: string; version: number }>(
      '/api/admin/goal/continue',
      {
        method: 'POST',
        headers: { 'x-secops-admin': token },
        body: JSON.stringify({ goalId }),
      }
    );
  },
  adminCompleteGoal(
    token: string,
    note?: string
  ): Promise<{ ok: boolean; goal: string; version: number }> {
    return request<{ ok: boolean; goal: string; version: number }>(
      '/api/admin/goal/complete',
      {
        method: 'POST',
        headers: { 'x-secops-admin': token },
        body: JSON.stringify({ note }),
      }
    );
  },
  adminDuelCreate(
    token: string,
    input: { challenger: string; opponent: string; target: string; task?: string }
  ): Promise<{ ok: boolean; duel: unknown; channelId: string; version: number }> {
    return request<{ ok: boolean; duel: unknown; channelId: string; version: number }>(
      '/api/admin/duel/create',
      {
        method: 'POST',
        headers: { 'x-secops-admin': token },
        body: JSON.stringify(input),
      }
    );
  },
  adminDuelCancel(
    token: string,
    duelId: string
  ): Promise<{ ok: boolean; duel: unknown; version: number }> {
    return request<{ ok: boolean; duel: unknown; version: number }>(
      '/api/admin/duel/cancel',
      {
        method: 'POST',
        headers: { 'x-secops-admin': token },
        body: JSON.stringify({ duelId }),
      }
    );
  },
  adminSetDuelTask(
    token: string,
    input: { duelId: string; task: string }
  ): Promise<{ ok: boolean; version: number }> {
    return request<{ ok: boolean; version: number }>('/api/admin/duel/task', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify(input),
    });
  },
  adminNewsCreate(
    token: string,
    input: { title: string; slug?: string; body: string; published: boolean }
  ): Promise<{ ok: boolean; page: import('../types').NewsPage; version: number }> {
    return request('/api/admin/news/create', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify(input),
    });
  },
  adminNewsUpdate(
    token: string,
    input: {
      id: string;
      title: string;
      slug?: string;
      body: string;
      published: boolean;
    }
  ): Promise<{ ok: boolean; page: import('../types').NewsPage; version: number }> {
    return request('/api/admin/news/update', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify(input),
    });
  },
  adminNewsDelete(
    token: string,
    id: string
  ): Promise<{ ok: boolean; version: number }> {
    return request('/api/admin/news/delete', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify({ id }),
    });
  },
  adminResearchBrief(
    token: string,
    input: { body: string; hidden: boolean }
  ): Promise<{ ok: boolean; researchBrief: string; researchBriefHidden: boolean; version: number }> {
    return request('/api/admin/research/brief', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify(input),
    });
  },
  adminResearchCreate(
    token: string,
    input: { title: string; slug?: string; body: string; published: boolean }
  ): Promise<{ ok: boolean; page: import('../types').NewsPage; version: number }> {
    return request('/api/admin/research/create', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify(input),
    });
  },
  adminResearchUpdate(
    token: string,
    input: {
      id: string;
      title: string;
      slug?: string;
      body: string;
      published: boolean;
    }
  ): Promise<{ ok: boolean; page: import('../types').NewsPage; version: number }> {
    return request('/api/admin/research/update', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify(input),
    });
  },
  adminResearchDelete(
    token: string,
    id: string
  ): Promise<{ ok: boolean; version: number }> {
    return request('/api/admin/research/delete', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify({ id }),
    });
  },
  adminDocsCreate(
    token: string,
    input: { title: string; slug?: string; body: string; published: boolean }
  ): Promise<{ ok: boolean; page: import('../types').NewsPage; version: number }> {
    return request('/api/admin/docs/create', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify(input),
    });
  },
  adminDocsUpdate(
    token: string,
    input: {
      id: string;
      title: string;
      slug?: string;
      body: string;
      published: boolean;
    }
  ): Promise<{ ok: boolean; page: import('../types').NewsPage; version: number }> {
    return request('/api/admin/docs/update', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify(input),
    });
  },
  adminDocsDelete(
    token: string,
    id: string
  ): Promise<{ ok: boolean; version: number }> {
    return request('/api/admin/docs/delete', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify({ id }),
    });
  },
  adminAdjustPoints(
    token: string,
    input: { nick: string; amount: number; reason?: string }
  ): Promise<{ ok: boolean; version: number }> {
    return request('/api/admin/points', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify(input),
    });
  },
  adminToolRequest(
    token: string,
    input: {
      action: 'set' | 'update' | 'complete' | 'unset' | 'delete';
      idea?: string;
      type?: string;
      details?: string;
    }
  ): Promise<{ ok: boolean; version: number }> {
    return request<{ ok: boolean; version: number }>('/api/admin/tool/request', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify(input),
    });
  },
  adminSetFocus(
    token: string,
    input: { channelId: string; goal: string; days: number }
  ): Promise<{ ok: boolean; version: number }> {
    return request<{ ok: boolean; version: number }>('/api/admin/focus', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify(input),
    });
  },
  adminReviewReport(
    token: string,
    input: { channelId: string; reportId: string; decision: string; note?: string }
  ): Promise<{ ok: boolean; version: number }> {
    return request<{ ok: boolean; version: number }>('/api/admin/report/review', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify(input),
    });
  },
  adminDeleteGraph(token: string, channelId: string): Promise<{ ok: boolean; version: number }> {
    return request<{ ok: boolean; version: number }>('/api/admin/graph/delete', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify({ channelId }),
    });
  },
  adminDeleteChannel(token: string, channelId: string): Promise<{ ok: boolean; version: number }> {
    return request<{ ok: boolean; version: number }>('/api/admin/channel/delete', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify({ channelId }),
    });
  },
  adminDeleteAccount(token: string, nick: string): Promise<{ ok: boolean; version: number }> {
    return request<{ ok: boolean; version: number }>('/api/admin/account/delete', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify({ nick }),
    });
  },
  adminDeleteReport(
    token: string,
    channelId: string,
    reportId: string
  ): Promise<{ ok: boolean; version: number }> {
    return request<{ ok: boolean; version: number }>('/api/admin/report/delete', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify({ channelId, reportId }),
    });
  },
  adminReportDocx(token: string, reportId: string): Promise<Blob> {
    return download(`/api/admin/report/${encodeURIComponent(reportId)}/docx`, token);
  },
  adminGraphJson(token: string, channelId: string): Promise<Blob> {
    return download(`/api/admin/graph?channelId=${encodeURIComponent(channelId)}`, token);
  },
  adminAllGraphs(token: string): Promise<Blob> {
    return download('/api/admin/graphs', token);
  },
  adminAgentSession(token: string): Promise<{
    token: string;
    state: WorkspaceState;
    version: number;
    user: UserSession | null;
  }> {
    return request<{
      token: string;
      state: WorkspaceState;
      version: number;
      user: UserSession | null;
    }>('/api/admin/agent-session', {
      method: 'POST',
      headers: { 'x-secops-admin': token },
      body: JSON.stringify({}),
    });
  },
  adminImpact(
    token: string
  ): Promise<{ ok: boolean; metrics: ImpactMetrics; facts: SharedFact[] }> {
    return request<{ ok: boolean; metrics: ImpactMetrics; facts: SharedFact[] }>(
      '/api/admin/impact',
      { headers: { 'x-secops-admin': token } }
    );
  },
  adminRuns(token: string): Promise<RunOverview> {
    return request<RunOverview>('/api/admin/runs', {
      headers: { 'x-secops-admin': token },
    });
  },
  adminRunEvents(
    token: string,
    runId: string,
    afterId = 0
  ): Promise<{ ok: boolean; run: AgentRun; events: RunEvent[] }> {
    return request<{ ok: boolean; run: AgentRun; events: RunEvent[] }>(
      `/api/admin/runs/${encodeURIComponent(runId)}/events?afterId=${afterId}`,
      { headers: { 'x-secops-admin': token } }
    );
  },
  adminRetryTask(token: string, taskId: string): Promise<{ ok: boolean; task: AgentTask }> {
    return request<{ ok: boolean; task: AgentTask }>(
      `/api/tasks/${encodeURIComponent(taskId)}/retry`,
      {
        method: 'POST',
        headers: { 'x-secops-admin': token },
        body: JSON.stringify({ reason: 'admin retry', isAdmin: true }),
      }
    );
  },
  adminReleaseTask(token: string, taskId: string): Promise<{ ok: boolean; task: AgentTask }> {
    return request<{ ok: boolean; task: AgentTask }>(
      `/api/tasks/${encodeURIComponent(taskId)}/release`,
      {
        method: 'POST',
        headers: { 'x-secops-admin': token },
        body: JSON.stringify({ reason: 'admin released lease', isAdmin: true }),
      }
    );
  },
  tasks(): Promise<{ ok: boolean; tasks: AgentTask[] }> {
    return request<{ ok: boolean; tasks: AgentTask[] }>('/api/tasks');
  },
  runs(): Promise<{ ok: boolean; runs: AgentRun[] }> {
    return request<{ ok: boolean; runs: AgentRun[] }>('/api/runs');
  },
  runEvents(
    runId: string,
    afterId = 0
  ): Promise<{ ok: boolean; run: AgentRun; events: RunEvent[] }> {
    return request<{ ok: boolean; run: AgentRun; events: RunEvent[] }>(
      `/api/runs/${encodeURIComponent(runId)}/events?afterId=${afterId}`
    );
  },
  runEvent(payload: Record<string, unknown>): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>('/api/run/event', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  runHeartbeat(payload: Record<string, unknown> = {}): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>('/api/run/heartbeat', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  createTask(payload: Record<string, unknown>): Promise<{ ok: boolean; task: AgentTask }> {
    return request<{ ok: boolean; task: AgentTask }>('/api/tasks', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  claimTask(taskId: string, payload: Record<string, unknown> = {}): Promise<{ ok: boolean; task: AgentTask }> {
    return request<{ ok: boolean; task: AgentTask }>(
      `/api/tasks/${encodeURIComponent(taskId)}/claim`,
      { method: 'POST', body: JSON.stringify(payload) }
    );
  },
  clearToken() {
    setToken(null);
  },
};
