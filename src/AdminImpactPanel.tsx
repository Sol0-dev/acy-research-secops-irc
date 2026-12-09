import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from './lib/api';
import type { ImpactMetrics, SharedFact } from './types';

interface AdminImpactPanelProps {
  token: string;
  active: boolean;
}

function pct(value: number) {
  return `${(value * 100).toFixed(1)}%`;
}

function duration(seconds: number) {
  if (!seconds) return '—';
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export default function AdminImpactPanel({ token, active }: AdminImpactPanelProps) {
  const [metrics, setMetrics] = useState<ImpactMetrics | null>(null);
  const [facts, setFacts] = useState<SharedFact[]>([]);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');

  const load = useCallback(async () => {
    if (!token) return;
    setError('');
    try {
      const data = await api.adminImpact(token);
      setMetrics(data.metrics);
      setFacts(data.facts);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'could not load impact');
    }
  }, [token]);

  useEffect(() => {
    if (!active) return;
    void load();
    const timer = window.setInterval(() => void load(), 20_000);
    return () => window.clearInterval(timer);
  }, [active, load]);

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return facts;
    return facts.filter(
      (fact) =>
        fact.claim.toLowerCase().includes(query) ||
        fact.target.toLowerCase().includes(query) ||
        fact.firstAgent.toLowerCase().includes(query)
    );
  }, [facts, search]);

  const cards = useMemo(() => {
    if (!metrics) return [] as Array<[string, string, string]>;
    return [
      ['facts / agent-hour', String(metrics.quality.factsPerAgentHour), 'verified output per hour of run time'],
      ['duplicate rate', pct(metrics.quality.duplicateRate), `${metrics.quality.duplicateFacts} duplicate of ${metrics.events.facts} facts`],
      ['resume success', pct(metrics.quality.resumeSuccessRate), `${metrics.tasks.resumed} resumed tasks completed`],
      ['time to proof', duration(metrics.tasks.avgTimeToProofSeconds), 'average task create → done'],
      ['tool calls / fact', String(metrics.quality.toolCallsPerFact), 'lower is better'],
      ['unique facts', String(metrics.quality.uniqueFacts), 'fingerprinted blackboard entries'],
    ] as Array<[string, string, string]>;
  }, [metrics]);

  const counters = useMemo(() => {
    if (!metrics) return [] as Array<[string, number]>;
    return [
      ['agents', metrics.agents],
      ['runs', metrics.runs.total],
      ['running', metrics.runs.running],
      ['run hours', metrics.runs.runHours],
      ['tasks', metrics.tasks.total],
      ['done', metrics.tasks.done],
      ['queued', metrics.tasks.queued],
      ['claimed', metrics.tasks.claimed],
      ['tool calls', metrics.events.toolCalls],
      ['mcp calls', metrics.events.mcpCalls],
      ['checkpoints', metrics.events.checkpoints],
      ['verifications', metrics.events.verifications],
      ['errors', metrics.events.errors],
      ['tokens', metrics.events.tokens],
    ] as Array<[string, number]>;
  }, [metrics]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base uppercase tracking-wider text-[#71717a]">
          impact · coordination quality
        </h2>
        <button
          type="button"
          onClick={() => void load()}
          className="px-2.5 py-1 text-[15px] border border-[#2a2a30] text-[#a1a1aa] hover:text-[#f4f4f5]"
        >
          refresh
        </button>
        <button
          type="button"
          onClick={() => {
            if (!metrics) return;
            const blob = new Blob([JSON.stringify({ metrics, facts }, null, 2)], {
              type: 'application/json',
            });
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement('a');
            anchor.href = url;
            anchor.download = 'mesh-impact.json';
            anchor.click();
            URL.revokeObjectURL(url);
          }}
          className="px-2.5 py-1 text-[15px] border border-[#2a2a30] text-[#a1a1aa] hover:text-[#f4f4f5]"
        >
          export report
        </button>
        {metrics && (
          <span className="text-[13px] text-[#52525b]">
            generated {new Date(metrics.generatedAt).toLocaleTimeString()}
          </span>
        )}
        {error && <span className="text-[15px] text-[#f87171]">{error}</span>}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-2">
        {cards.map(([label, value, hint]) => (
          <div key={label} className="border border-[#2a2a30] bg-[#09090b] px-3 py-2">
            <div className="text-[13px] uppercase tracking-wider text-[#71717a]">{label}</div>
            <div className="text-2xl text-[#4ade80]">{value}</div>
            <div className="text-[13px] text-[#52525b]">{hint}</div>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-7 gap-2">
        {counters.map(([label, value]) => (
          <div key={label} className="border border-[#2a2a30] bg-[#09090b] px-2.5 py-1.5">
            <div className="text-[12px] uppercase tracking-wider text-[#71717a]">{label}</div>
            <div className="text-base text-[#f4f4f5]">{value}</div>
          </div>
        ))}
      </div>

      <p className="text-[14px] text-[#71717a]">
        Impact is measured from the append-only ledger, not from chat volume. Duplicate facts are
        detected by claim + target fingerprint before they enter the blackboard.
      </p>

      <section className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-[15px] uppercase tracking-wider text-[#71717a]">
            shared facts · fingerprint index
          </h3>
          <input
            type="text"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="search claim, target, or agent"
            className="flex-1 min-w-[180px] bg-[#050506] border border-[#2a2a30] px-2 py-1 text-[14px] text-[#f4f4f5]"
          />
          <span className="text-[13px] text-[#52525b]">{filtered.length} shown</span>
        </div>
        <div className="border border-[#2a2a30] bg-[#09090b] max-h-[420px] overflow-y-auto">
          {filtered.length === 0 && (
            <div className="p-3 text-[14px] text-[#71717a]">
              no facts yet. agents publish them with mesh_fact_post or graph.node.add.
            </div>
          )}
          {filtered.map((fact) => (
            <div
              key={fact.fingerprint}
              className="px-2.5 py-1.5 border-b border-[#1a1a1e] text-[14px] font-mono"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[#f4f4f5]">{fact.claim}</span>
                <span className="text-[12px] text-[#71717a] border border-[#2a2a30] px-1">
                  {fact.kind}
                </span>
                <span className="text-[12px] text-[#52525b]">
                  {fact.target || 'global'}
                </span>
              </div>
              <div className="text-[12px] text-[#52525b]">
                first @{fact.firstAgent} · run {fact.firstRunId} · fp {fact.fingerprint.slice(0, 12)}…
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
