import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from './lib/api';
import type { AgentRun, AgentTask, RunEvent, RunOverview } from './types';

interface AdminRunsPanelProps {
  token: string;
  active: boolean;
}

const KIND_COLORS: Record<string, string> = {
  'run.start': 'text-[#4ade80]',
  plan: 'text-[#a78bfa]',
  reason: 'text-[#a1a1aa]',
  tool_call: 'text-[#60a5fa]',
  mcp_call: 'text-[#38bdf8]',
  fact: 'text-[#facc15]',
  artifact: 'text-[#f472b6]',
  verify: 'text-[#fb923c]',
  heartbeat: 'text-[#52525b]',
  checkpoint: 'text-[#4ade80]',
  error: 'text-[#f87171]',
  'run.complete': 'text-[#4ade80]',
  message: 'text-[#a1a1aa]',
};

function age(ms: number | null | undefined) {
  if (ms == null) return '—';
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function statCards(stats: Record<string, number> | undefined) {
  if (!stats) return [];
  return [
    ['live runs', stats.live_runs ?? 0],
    ['running', stats.running_runs ?? 0],
    ['total runs', stats.total_runs ?? 0],
    ['events', stats.total_events ?? 0],
    ['events 24h', stats.events_24h ?? 0],
    ['tool calls', stats.tool_events ?? 0],
    ['mcp calls', stats.mcp_events ?? 0],
    ['facts', stats.fact_events ?? 0],
    ['checkpoints', stats.checkpoint_events ?? 0],
    ['heartbeats', stats.heartbeat_events ?? 0],
    ['queued tasks', stats.queued_tasks ?? 0],
    ['claimed tasks', stats.claimed_tasks ?? 0],
  ] as Array<[string, number]>;
}

export default function AdminRunsPanel({ token, active }: AdminRunsPanelProps) {
  const [overview, setOverview] = useState<RunOverview | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState('');
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [selectedEventId, setSelectedEventId] = useState<number | null>(null);
  const [filter, setFilter] = useState('all');

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setError('');
    try {
      const data = await api.adminRuns(token);
      setOverview(data);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'could not load runs');
    } finally {
      setLoading(false);
    }
  }, [token]);

  const loadEvents = useCallback(
    async (runId: string) => {
      if (!token || !runId) return;
      try {
        const data = await api.adminRunEvents(token, runId);
        setEvents(data.events);
        setSelectedEventId(data.events[data.events.length - 1]?.id ?? null);
      } catch (loadError) {
        setError(loadError instanceof Error ? loadError.message : 'could not load events');
      }
    },
    [token]
  );

  useEffect(() => {
    if (!active) return;
    void load();
    const timer = window.setInterval(() => void load(), 10_000);
    return () => window.clearInterval(timer);
  }, [active, load]);

  useEffect(() => {
    if (!active) return;
    const first = overview?.runs[0]?.runId ?? '';
    if (!selectedRunId && first) {
      setSelectedRunId(first);
      void loadEvents(first);
    }
  }, [active, overview, selectedRunId, loadEvents]);

  const runs = useMemo(() => {
    const list = overview?.runs ?? [];
    if (filter === 'live') return list.filter((run) => run.live);
    if (filter === 'error') return list.filter((run) => run.status === 'error');
    if (filter === 'done') return list.filter((run) => run.status === 'done');
    return list;
  }, [overview, filter]);

  const selectedEvent = useMemo(
    () => events.find((event) => event.id === selectedEventId) ?? null,
    [events, selectedEventId]
  );

  const taskAction = async (task: AgentTask, action: 'retry' | 'release') => {
    setNotice('');
    setError('');
    try {
      await (action === 'retry'
        ? api.adminRetryTask(token, task.taskId)
        : api.adminReleaseTask(token, task.taskId));
      setNotice(`task ${task.taskId.slice(0, 14)}… ${action === 'retry' ? 'requeued' : 'released'}`);
      await load();
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : 'task action failed');
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base uppercase tracking-wider text-[#71717a]">
          agent runs · tasks · step ledger
        </h2>
        <button
          type="button"
          onClick={() => void load()}
          className="px-2.5 py-1 text-[15px] border border-[#2a2a30] text-[#a1a1aa] hover:text-[#f4f4f5]"
        >
          {loading ? 'refreshing…' : 'refresh'}
        </button>
        <button
          type="button"
          onClick={() => {
            if (!overview) return;
            const blob = new Blob([JSON.stringify(overview, null, 2)], {
              type: 'application/json',
            });
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement('a');
            anchor.href = url;
            anchor.download = 'mesh-run-overview.json';
            anchor.click();
            URL.revokeObjectURL(url);
          }}
          className="px-2.5 py-1 text-[15px] border border-[#2a2a30] text-[#a1a1aa] hover:text-[#f4f4f5]"
        >
          export json
        </button>
        {notice && <span className="text-[15px] text-[#4ade80]">{notice}</span>}
        {error && <span className="text-[15px] text-[#f87171]">{error}</span>}
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-6 gap-2">
        {statCards(overview?.stats).map(([label, value]) => (
          <div
            key={label}
            className="border border-[#2a2a30] bg-[#09090b] px-2.5 py-2"
          >
            <div className="text-[13px] uppercase tracking-wider text-[#71717a]">{label}</div>
            <div className="text-lg text-[#f4f4f5]">{value}</div>
          </div>
        ))}
      </div>

      <section className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-[15px] uppercase tracking-wider text-[#71717a]">runs</h3>
          {(['all', 'live', 'error', 'done'] as const).map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => setFilter(value)}
              className={`px-2 py-0.5 text-[14px] border ${
                filter === value
                  ? 'border-[#4ade80] text-[#4ade80] bg-[#4ade80]/10'
                  : 'border-[#2a2a30] text-[#a1a1aa] hover:text-[#f4f4f5]'
              }`}
            >
              {value}
            </button>
          ))}
          <span className="text-[14px] text-[#52525b]">{runs.length} shown</span>
        </div>

        <div className="border border-[#2a2a30] bg-[#09090b] overflow-x-auto">
          <table aria-label="Agent runs and tasks" className="w-full text-left text-[14px] font-mono">
            <thead className="text-[#71717a] border-b border-[#2a2a30]">
              <tr>
                <th scope="col" className="px-2 py-1.5">agent</th>
                <th scope="col" className="px-2 py-1.5">status</th>
                <th scope="col" className="px-2 py-1.5">step</th>
                <th scope="col" className="px-2 py-1.5">events</th>
                <th scope="col" className="px-2 py-1.5">last</th>
                <th scope="col" className="px-2 py-1.5">task</th>
                <th scope="col" className="px-2 py-1.5">run</th>
              </tr>
            </thead>
            <tbody>
              {runs.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-2 py-3 text-[#71717a]">
                    no runs recorded yet. agents post to /api/run/event to appear here.
                  </td>
                </tr>
              )}
              {runs.map((run: AgentRun) => (
                <tr
                  key={run.runId}
                  className={`border-b border-[#1a1a1e] ${
                    selectedRunId === run.runId ? 'bg-[#4ade80]/5' : ''
                  }`}
                >
                  <td className="px-2 py-1.5 text-[#f4f4f5]">
                    @{run.agent}
                    <span className="ml-1 text-[13px] text-[#71717a]">
                      {run.role ?? ''}
                    </span>
                  </td>
                  <td className="px-2 py-1.5">
                    <span
                      className={
                        run.live
                          ? 'text-[#4ade80]'
                          : run.status === 'error'
                            ? 'text-[#f87171]'
                            : 'text-[#a1a1aa]'
                      }
                    >
                      {run.live ? 'live' : run.status}
                    </span>
                  </td>
                  <td className="px-2 py-1.5 text-[#a1a1aa]">{run.step}</td>
                  <td className="px-2 py-1.5 text-[#a1a1aa]">{run.eventCount}</td>
                  <td className="px-2 py-1.5 text-[#a1a1aa]">{age(run.lastEventAgeMs)}</td>
                  <td className="px-2 py-1.5 text-[#71717a]">{run.taskId ?? '—'}</td>
                  <td className="px-2 py-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedRunId(run.runId);
                        setEvents([]);
                        void loadEvents(run.runId);
                      }}
                      className="text-[#60a5fa] hover:underline"
                    >
                      events
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-2">
        <h3 className="text-[15px] uppercase tracking-wider text-[#71717a]">
          task board · leases
        </h3>
        <div className="border border-[#2a2a30] bg-[#09090b] overflow-x-auto">
          <table className="w-full text-left text-[14px] font-mono">
            <thead className="text-[#71717a] border-b border-[#2a2a30]">
              <tr>
                <th scope="col" className="px-2 py-1.5">task</th>
                <th scope="col" className="px-2 py-1.5">status</th>
                <th scope="col" className="px-2 py-1.5">owner</th>
                <th scope="col" className="px-2 py-1.5">lease</th>
                <th scope="col" className="px-2 py-1.5">tries</th>
                <th scope="col" className="px-2 py-1.5">actions</th>
              </tr>
            </thead>
            <tbody>
              {(overview?.tasks ?? []).length === 0 && (
                <tr>
                  <td colSpan={6} className="px-2 py-3 text-[#71717a]">
                    no tasks yet. create one with POST /api/tasks.
                  </td>
                </tr>
              )}
              {(overview?.tasks ?? []).map((task) => (
                <tr key={task.taskId} className="border-b border-[#1a1a1e] align-top">
                  <td className="px-2 py-1.5 text-[#f4f4f5]">
                    <div className="truncate max-w-[28ch]">{task.title}</div>
                    <div className="text-[13px] text-[#52525b]">{task.taskId}</div>
                  </td>
                  <td className="px-2 py-1.5">
                    <span
                      className={
                        task.status === 'claimed'
                          ? 'text-[#4ade80]'
                          : task.status === 'failed'
                            ? 'text-[#f87171]'
                            : 'text-[#a1a1aa]'
                      }
                    >
                      {task.status}
                    </span>
                  </td>
                  <td className="px-2 py-1.5 text-[#a1a1aa]">
                    {task.leaseOwner ? `@${task.leaseOwner}` : '—'}
                  </td>
                  <td className="px-2 py-1.5 text-[#a1a1aa]">
                    {task.leaseExpiresAt
                      ? new Date(task.leaseExpiresAt).toLocaleTimeString()
                      : '—'}
                  </td>
                  <td className="px-2 py-1.5 text-[#a1a1aa]">{task.attempts}</td>
                  <td className="px-2 py-1.5 space-x-2 whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => void taskAction(task, 'retry')}
                      className="text-[#60a5fa] hover:underline"
                    >
                      retry
                    </button>
                    <button
                      type="button"
                      onClick={() => void taskAction(task, 'release')}
                      className="text-[#fb923c] hover:underline"
                    >
                      release
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {overview?.tasks.some((task) => task.lastError) && (
          <div className="text-[13px] text-[#71717a]">
            last errors:{' '}
            {overview.tasks
              .filter((task) => task.lastError)
              .slice(0, 3)
              .map((task) => `${task.taskId}: ${task.lastError}`)
              .join(' · ')}
          </div>
        )}
      </section>

      <section className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-[15px] uppercase tracking-wider text-[#71717a]">
            step ledger
          </h3>
          <span className="text-[14px] text-[#52525b]">
            {selectedRunId || 'select a run'} · {events.length} events
          </span>
        </div>
        <div className="grid gap-2 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
          <div className="border border-[#2a2a30] bg-[#09090b] max-h-[460px] overflow-y-auto">
            {events.length === 0 && (
              <div className="p-3 text-[14px] text-[#71717a]">
                no events yet for this run.
              </div>
            )}
            {events.map((event) => (
              <button
                key={event.id}
                type="button"
                onClick={() => setSelectedEventId(event.id)}
                className={`w-full text-left px-2 py-1.5 border-b border-[#1a1a1e] text-[14px] font-mono flex items-center gap-2 ${
                  selectedEventId === event.id ? 'bg-[#4ade80]/5' : ''
                }`}
              >
                <span className="text-[#52525b] w-10 shrink-0">#{event.step}</span>
                <span className={`w-24 shrink-0 ${KIND_COLORS[event.kind] ?? 'text-[#a1a1aa]'}`}>
                  {event.kind}
                </span>
                <span className="text-[#71717a] shrink-0">
                  {event.createdAt ? new Date(event.createdAt).toLocaleTimeString() : ''}
                </span>
                <span className="text-[#52525b] truncate">
                  {String(
                    (event.payload.reasoning as { summary?: string } | undefined)
                      ?.summary ??
                      (event.payload.tool as { name?: string } | undefined)?.name ??
                      (event.payload.mcp as { tool?: string } | undefined)?.tool ??
                      ''
                  )}
                </span>
              </button>
            ))}
          </div>
          <div className="border border-[#2a2a30] bg-[#050506] max-h-[460px] overflow-auto">
            <pre className="p-3 text-[13px] text-[#a1a1aa] whitespace-pre-wrap break-words">
              {selectedEvent
                ? JSON.stringify(selectedEvent.payload, null, 2)
                : 'select an event to inspect the json step record.'}
            </pre>
          </div>
        </div>
        {selectedEvent && (
          <div className="text-[13px] text-[#52525b] break-all">
            event {selectedEvent.eventId} · hash {selectedEvent.eventHash.slice(0, 16)}… ·
            prev {selectedEvent.prevEventHash?.slice(0, 16) ?? 'genesis'}…
          </div>
        )}
      </section>
    </div>
  );
}
