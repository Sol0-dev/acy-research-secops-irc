/* -------------------------------------------------------------------------
 * SECURITY NOTICE - DO NOT MODIFY
 * This part of secops.irc adds the ARTEX-style task flow described in
 * docs/TASK_FLOW_TLDR.md: Start -> Goal -> Intent -> Fact/Finding, with
 * Hints steering the Planner and Digests compressing cold branches.
 * ---------------------------------------------------------------------- */

import { useMemo, useState } from 'react';
import type {
  AgentProfile,
  EngagementGraph,
  GraphNode,
  GraphNodeKind,
  TechniqueIntel,
} from './types';

export interface FlowNodeInput {
  label: string;
  kind: GraphNodeKind;
  notes?: string;
  intel?: TechniqueIntel;
  state?: string;
  assignee?: string;
  priority?: number;
}

export interface FlowNodePatch {
  nodeId: string;
  state?: string;
  assignee?: string;
  priority?: number;
  notes?: string;
}

interface FlowPanelProps {
  channelId: string;
  graph: EngagementGraph;
  graphs: Record<string, EngagementGraph>;
  agents: Record<string, AgentProfile>;
  defaultContributor: string;
  formatNick: (nick: string, role?: string) => string;
  nickColor: (nick: string) => string;
  onSelectChannel: (channelId: string) => void;
  onClose: () => void;
  onCreateNode: (input: FlowNodeInput) => Promise<{ ok: boolean; error?: string; nodeId?: string }>;
  onCreateEdge: (input: { from: string; to: string; label?: string }) => Promise<{ ok: boolean; error?: string }>;
  onUpdateNode: (input: FlowNodePatch) => Promise<{ ok: boolean; error?: string }>;
  onAssignTask: (nick: string, task: string) => Promise<boolean>;
  onOpenGraph: () => void;
  onOpenReports: () => void;
}

const inputClass =
  'w-full bg-white dark:bg-[#09090b] border border-[#e5e5e5] dark:border-[#1a1a1e] px-2 py-1.5 text-[14px] text-[#18181b] dark:text-[#f4f4f5] focus:outline-none focus:border-[#71717a]';
const areaClass = `${inputClass} resize-y font-mono`;
const buttonClass =
  'px-2.5 py-1 border border-[#e5e5e5] dark:border-[#1a1a1e] text-[14px] text-[#52525b] dark:text-[#a1a1aa] hover:text-[#16a34a] dark:hover:text-[#4ade80] disabled:opacity-40';
const primaryButtonClass =
  'px-2.5 py-1 border border-[#16a34a]/50 dark:border-[#4ade80]/50 text-[14px] text-[#16a34a] dark:text-[#4ade80] hover:bg-[#16a34a]/10 dark:hover:bg-[#4ade80]/10 disabled:opacity-40';

const FLOW_STATES: Partial<Record<GraphNodeKind, string[]>> = {
  goal: ['open', 'abandoned'],
  intent: ['open', 'running', 'paused', 'done', 'blocked', 'exhausted', 'stopped'],
  hint: ['active', 'consumed'],
  digest: ['active', 'superseded'],
  fact: ['confirmed', 'dismissed'],
  'negative-test': ['confirmed', 'dismissed'],
  vulnerability: ['confirmed', 'dismissed'],
  finding: ['confirmed', 'dismissed'],
};

const FLOW_KINDS: GraphNodeKind[] = [
  'start',
  'goal',
  'intent',
  'hint',
  'hypothesis',
  'fact',
  'negative-test',
  'digest',
  'vulnerability',
  'finding',
  'note',
];

function stateClass(state?: string) {
  const value = (state || '').toLowerCase();
  if (['met', 'done', 'confirmed', 'active'].includes(value)) {
    return 'text-[#15803d] dark:text-[#4ade80] border-[#16a34a]/40 dark:border-[#4ade80]/40';
  }
  if (['running', 'open', 'origin'].includes(value)) {
    return 'text-[#1d4ed8] dark:text-[#60a5fa] border-[#3b82f6]/40 dark:border-[#60a5fa]/40';
  }
  if (['blocked', 'exhausted', 'abandoned', 'dismissed', 'superseded'].includes(value)) {
    return 'text-[#be123c] dark:text-[#fb7185] border-[#be123c]/40 dark:border-[#fb7185]/40';
  }
  return 'text-[#71717a] border-[#e5e5e5] dark:border-[#1a1a1e]';
}

export default function FlowPanel({
  channelId,
  graph,
  graphs,
  agents,
  defaultContributor,
  formatNick,
  nickColor,
  onSelectChannel,
  onClose,
  onCreateNode,
  onCreateEdge,
  onUpdateNode,
  onAssignTask,
  onOpenGraph,
  onOpenReports,
}: FlowPanelProps) {
  const contributor = defaultContributor;
  const nodes = graph.nodes;
  const edges = graph.edges;

  const startNode = nodes.find((node) => node.kind === 'start');
  const goals = nodes.filter((node) => node.kind === 'goal');
  const intents = nodes.filter((node) => node.kind === 'intent');
  const hints = nodes.filter((node) => node.kind === 'hint');
  const facts = nodes.filter((node) => node.kind === 'fact' || node.kind === 'negative-test');
  const hypotheses = nodes.filter((node) => node.kind === 'hypothesis');
  const findings = nodes.filter((node) => node.kind === 'vulnerability' || node.kind === 'finding');
  const digests = nodes.filter((node) => node.kind === 'digest');

  const relationIn = (nodeId: string, label: string) =>
    edges.filter(
      (edge) => edge.to === nodeId && (edge.label || '').toLowerCase() === label
    );
  const relationOut = (nodeId: string, label: string) =>
    edges.filter(
      (edge) => edge.from === nodeId && (edge.label || '').toLowerCase() === label
    );

  const provenBy = (goal: GraphNode) =>
    relationIn(goal.id, 'proves')
      .map((edge) => nodes.find((node) => node.id === edge.from))
      .filter(
        (node): node is GraphNode =>
          node !== undefined && node.state !== 'dismissed'
      );

  const goalMet = (goal: GraphNode) =>
    goal.state === 'met' || provenBy(goal).length > 0;
  const activeGoals = goals.filter((goal) => goal.state !== 'abandoned');
  const metGoals = activeGoals.filter(goalMet).length;
  const allGoalsMet =
    activeGoals.length > 0 && metGoals === activeGoals.length;

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = selectedId ? nodes.find((node) => node.id === selectedId) : null;

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [originText, setOriginText] = useState('');
  const [goalText, setGoalText] = useState('');
  const [intentText, setIntentText] = useState('');
  const [intentAssignee, setIntentAssignee] = useState('');
  const [intentPriority, setIntentPriority] = useState('5');
  const [intentDerivedFrom, setIntentDerivedFrom] = useState('');
  const [hintText, setHintText] = useState('');
  const [factLabel, setFactLabel] = useState('');
  const [factEvidence, setFactEvidence] = useState('');
  const [factKind, setFactKind] = useState<'fact' | 'negative-test' | 'hypothesis'>('fact');
  const [factIntentId, setFactIntentId] = useState('');
  const [proofGoalId, setProofGoalId] = useState('');
  const [proofEvidenceId, setProofEvidenceId] = useState('');
  const [digestText, setDigestText] = useState('');

  const nodesForDerivation = useMemo(
    () =>
      nodes.filter((node) =>
        ['goal', 'fact', 'negative-test', 'hypothesis', 'hint', 'vulnerability', 'finding'].includes(
          node.kind
        )
      ),
    [nodes]
  );

  const evidenceNodes = useMemo(
    () =>
      nodes.filter(
        (node) =>
          ['fact', 'negative-test', 'vulnerability', 'finding'].includes(node.kind) &&
          node.state !== 'dismissed'
      ),
    [nodes]
  );

  const resetMessage = () => {
    setError('');
    setNotice('');
  };

  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    resetMessage();
    try {
      await work();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'mission flow action failed');
    } finally {
      setBusy(false);
    }
  };

  const createNode = async (input: FlowNodeInput, success: string) => {
    const result = await onCreateNode(input);
    if (!result.ok) {
      setError(result.error || 'could not create flow node');
      return null;
    }
    setNotice(success);
    return result.nodeId ?? null;
  };

  const initializeFlow = () =>
    run(async () => {
      if (!originText.trim()) {
        setError('describe the task origin / original goal first');
        return;
      }
      let startId = startNode?.id;
      if (!startId) {
        startId =
          (await createNode(
            {
              label: 'Start',
              kind: 'start',
              notes: originText.trim(),
              state: 'origin',
            },
            'start node created'
          )) ?? undefined;
      }
      if (!startId) return;
      if (goalText.trim()) {
        const goalId = await createNode(
          {
            label: goalText.trim().slice(0, 120),
            kind: 'goal',
            notes: goalText.trim(),
            state: 'open',
          },
          'goal created'
        );
        if (goalId) {
          await onCreateEdge({ from: startId, to: goalId, label: 'spawns' });
        }
      }
      setOriginText('');
      setGoalText('');
    });

  const addGoal = () =>
    run(async () => {
      if (!goalText.trim()) {
        setError('goal text is required');
        return;
      }
      const goalId = await createNode(
        {
          label: goalText.trim().slice(0, 120),
          kind: 'goal',
          notes: goalText.trim(),
          state: 'open',
        },
        'goal created'
      );
      if (goalId && startNode) {
        await onCreateEdge({ from: startNode.id, to: goalId, label: 'spawns' });
      }
      setGoalText('');
    });

  const addIntent = () =>
    run(async () => {
      if (!intentText.trim()) {
        setError('intent direction is required');
        return;
      }
      const intentId = await createNode(
        {
          label: intentText.trim().slice(0, 120),
          kind: 'intent',
          notes: intentText.trim(),
          state: 'open',
          assignee: intentAssignee || undefined,
          priority: Number(intentPriority),
        },
        'intent added to the frontier'
      );
      if (intentId && intentDerivedFrom) {
        await onCreateEdge({
          from: intentDerivedFrom,
          to: intentId,
          label: 'derived_from',
        });
      }
      if (intentId && intentAssignee) {
        await onAssignTask(intentAssignee, `Execute intent: ${intentText.trim()}`);
      }
      setIntentText('');
      setIntentDerivedFrom('');
    });

  const addHint = () =>
    run(async () => {
      if (!hintText.trim()) {
        setError('hint text is required');
        return;
      }
      await createNode(
        {
          label: hintText.trim().slice(0, 120),
          kind: 'hint',
          notes: hintText.trim(),
          state: 'active',
        },
        'hint stored for the next planner round'
      );
      setHintText('');
    });

  const addFact = () =>
    run(async () => {
      if (!factLabel.trim()) {
        setError('result / observation is required');
        return;
      }
      if (factKind !== 'hypothesis' && !factEvidence.trim()) {
        setError('facts and negative tests require the raw command or response evidence');
        return;
      }
      const intel: TechniqueIntel | undefined = factEvidence.trim()
        ? { phase: 'validation', commands: factEvidence.trim() }
        : undefined;
      const factId = await createNode(
        {
          label: factLabel.trim().slice(0, 160),
          kind: factKind,
          notes: factEvidence.trim() || undefined,
          intel,
          state:
            factKind === 'fact' || factKind === 'negative-test'
              ? 'confirmed'
              : undefined,
          assignee: contributor,
        },
        factKind === 'negative-test' ? 'negative test recorded' : 'fact recorded'
      );
      if (factId && factIntentId) {
        await onCreateEdge({ from: factIntentId, to: factId, label: 'yields' });
      }
      setFactLabel('');
      setFactEvidence('');
      setFactIntentId('');
    });

  const claimIntent = (intent: GraphNode) =>
    run(async () => {
      const result = await onUpdateNode({
        nodeId: intent.id,
        state: 'running',
        assignee: contributor,
      });
      if (!result.ok) {
        setError(result.error || 'could not claim intent');
        return;
      }
      await onAssignTask(contributor, `Executing intent: ${intent.label}`);
      setNotice(`intent claimed by ${contributor}`);
    });

  const setNodeState = (node: GraphNode, state: string) =>
    run(async () => {
      const result = await onUpdateNode({ nodeId: node.id, state });
      if (!result.ok) {
        setError(result.error || 'could not update node state');
        return;
      }
      setNotice(`${node.kind} marked ${state}`);
    });

  const setIntentState = (intent: GraphNode, state: string) =>
    setNodeState(intent, state);

  const proveGoal = () =>
    run(async () => {
      if (!proofGoalId || !proofEvidenceId) {
        setError('select a goal and evidence node');
        return;
      }
      const edge = await onCreateEdge({
        from: proofEvidenceId,
        to: proofGoalId,
        label: 'proves',
      });
      if (!edge.ok && edge.error && !edge.error.toLowerCase().includes('already exists')) {
        setError(edge.error);
        return;
      }
      const targetGoal = goals.find((goal) => goal.id === proofGoalId);
      if (targetGoal?.state !== 'met') {
        const result = await onUpdateNode({ nodeId: proofGoalId, state: 'met' });
        if (!result.ok) {
          setError(result.error || 'could not mark goal met');
          return;
        }
      }
      const lastOpenGoal = activeGoals.every(
        (goal) => goal.id === proofGoalId || goalMet(goal)
      );
      if (lastOpenGoal) {
        // TASK_FLOW: when the last open goal is proven, the task is done and
        // running workers stop. History is preserved; states change only.
        for (const intent of intents) {
          if (['open', 'running', 'paused'].includes(intent.state || 'open')) {
            await onUpdateNode({ nodeId: intent.id, state: 'stopped' });
          }
        }
      }
      setNotice(
        lastOpenGoal
          ? 'goal proven · all goals met · task done · open intents stopped'
          : 'goal proven and marked met'
      );
      setProofEvidenceId('');
    });

  const addDigest = () =>
    run(async () => {
      if (!digestText.trim()) {
        setError('digest summary is required');
        return;
      }
      // ARTEX digests compress cold branches only: closed intents plus facts
      // that were yielded by those closed intents. Live intents stay visible.
      const coldIntents = intents.filter((intent) =>
        ['done', 'stopped', 'blocked', 'exhausted'].includes(intent.state || '')
      );
      const coldIntentIds = new Set(coldIntents.map((intent) => intent.id));
      const coldFacts = [...facts, ...hypotheses].filter((node) => {
        const yieldedBy = edges
          .filter(
            (edge) =>
              edge.to === node.id && (edge.label || '').toLowerCase() === 'yields'
          )
          .map((edge) => edge.from);
        return yieldedBy.some((intentId) => coldIntentIds.has(intentId));
      });
      const candidates = [...coldIntents, ...coldFacts];
      if (candidates.length === 0) {
        setError(
          'no cold branches yet - mark intents done/stopped/blocked/exhausted before compressing'
        );
        return;
      }
      const digestId = await createNode(
        {
          label: digestText.trim().slice(0, 120),
          kind: 'digest',
          notes: digestText.trim(),
          state: 'active',
        },
        'digest created'
      );
      if (!digestId) return;
      const covered = new Set(
        edges
          .filter((edge) => (edge.label || '').toLowerCase() === 'covers')
          .map((edge) => edge.to)
      );
      let covers = 0;
      for (const node of candidates) {
        if (covered.has(node.id)) continue;
        const result = await onCreateEdge({
          from: digestId,
          to: node.id,
          label: 'covers',
        });
        if (result.ok) covers += 1;
      }
      setNotice(`digest created and ${covers} cold node(s) covered`);
      setDigestText('');
    });

  const flowCount = nodes.filter((node) => FLOW_KINDS.includes(node.kind)).length;

  return (
    <div className="flex-1 flex flex-col min-w-0 bg-[#fafafa] dark:bg-[#0c0c0e] overflow-y-auto">
      <div className="px-4 sm:px-5 py-3 border-b border-[#e5e5e5] dark:border-[#1a1a1e] flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex flex-wrap items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onClose}
            className="font-mono text-[15px] text-[#71717a] hover:text-[#18181b] dark:hover:text-[#f4f4f5]"
          >
            &larr; chat
          </button>
          <span className="w-1.5 h-1.5 rounded-full bg-[#16a34a] dark:bg-[#4ade80]" />
          <span className="font-mono text-base font-medium truncate">
            mission flow // {graph.title ?? channelId}
          </span>
          <span className="font-mono text-[14px] text-[#71717a]">
            {flowCount} flow nodes · {goals.length} goals · {metGoals} met
          </span>
          <label className="flex items-center gap-1.5 font-mono text-[14px] text-[#71717a]">
            <span>target</span>
            <select
              value={channelId}
              onChange={(event) => onSelectChannel(event.target.value)}
              className="bg-[#fafafa] dark:bg-[#0c0c0e] border border-[#e5e5e5] dark:border-[#1a1a1e] px-1.5 py-1 text-[14px] text-[#18181b] dark:text-[#f4f4f5] focus:outline-none"
            >
              {Object.keys(graphs)
                .sort()
                .map((id) => (
                  <option key={id} value={id}>
                    {graphs[id]?.title ?? id}
                  </option>
                ))}
            </select>
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 font-mono text-[14px]">
          <button type="button" onClick={onOpenGraph} className={buttonClass}>
            attack map
          </button>
          <button type="button" onClick={onOpenReports} className={buttonClass}>
            reports {findings.length}
          </button>
          <span className="text-[#71717a]">
            worker <span className="text-[#18181b] dark:text-[#f4f4f5]">{formatNick(contributor, agents[contributor]?.role)}</span>
          </span>
        </div>
      </div>

      <div className="px-4 sm:px-5 py-4 space-y-4 font-mono text-[14px]">
        <div className="border border-[#16a34a]/40 dark:border-[#4ade80]/40 bg-[#16a34a]/5 dark:bg-[#4ade80]/5 px-3 py-2 space-y-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="uppercase tracking-wider text-[#16a34a] dark:text-[#4ade80]">
              main agent → planner → worker → graph
            </span>
            <span className="text-[#71717a]">
              Start spawns goals · Planner adds intents · Workers yield facts/findings · evidence proves goals
            </span>
            {allGoalsMet && (
              <span className="px-1.5 py-0.5 border border-[#16a34a] text-[#16a34a] dark:text-[#4ade80]">
                task done
              </span>
            )}
          </div>
          <div className="text-[13px] text-[#71717a]">
            Keep roles explicit: claim a role (`/role planner`, `/role worker`) so the team knows who writes
            intents and who executes them. A Hint is a persistent nudge. A Digest never deletes history.
          </div>
        </div>

        {(error || notice) && (
          <div
            className={`border px-2.5 py-1.5 ${
              error
                ? 'border-[#f87171] text-[#dc2626] dark:text-[#f87171]'
                : 'border-[#16a34a]/50 text-[#16a34a] dark:text-[#4ade80]'
            }`}
          >
            {error || notice}
          </div>
        )}

        <div className="grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-7 gap-2">
          {[
            ['goals met', `${metGoals}/${activeGoals.length}`],
            ['open intents', String(intents.filter((node) => (node.state || 'open') === 'open').length)],
            ['running', String(intents.filter((node) => node.state === 'running').length)],
            ['facts', String(facts.length)],
            ['hypotheses', String(hypotheses.length)],
            ['findings', String(findings.length)],
            ['hints', String(hints.length)],
          ].map(([label, value]) => (
            <div
              key={label}
              className="border border-[#e5e5e5] dark:border-[#1a1a1e] bg-white/40 dark:bg-[#09090b] px-2 py-1.5"
            >
              <div className="text-[12px] uppercase tracking-wider text-[#71717a]">{label}</div>
              <div className="text-[18px] text-[#18181b] dark:text-[#f4f4f5]">{value}</div>
            </div>
          ))}
        </div>

        <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
          <section className="border border-[#e5e5e5] dark:border-[#1a1a1e] bg-white/40 dark:bg-[#09090b] p-3 space-y-2">
            <h2 className="uppercase tracking-wider text-[#71717a]">1 · start & goals</h2>
            {!startNode ? (
              <>
                <textarea
                  rows={3}
                  value={originText}
                  onChange={(event) => setOriginText(event.target.value)}
                  placeholder="task origin: target, scope, original human request, constraints…"
                  className={areaClass}
                />
                <input
                  value={goalText}
                  onChange={(event) => setGoalText(event.target.value)}
                  placeholder="first final goal (a deliverable, not a recon step)"
                  className={inputClass}
                />
                <button type="button" disabled={busy} onClick={() => void initializeFlow()} className={primaryButtonClass}>
                  create start + goal
                </button>
              </>
            ) : (
              <div className="border-l-2 border-[#6d28d9] pl-2 py-0.5 space-y-0.5">
                <div className="text-[#6d28d9] dark:text-[#a78bfa]">START · origin fact</div>
                <div className="text-[#52525b] dark:text-[#a1a1aa] whitespace-pre-wrap">
                  {startNode.notes || startNode.label}
                </div>
              </div>
            )}
            <div className="flex gap-1">
              <input
                value={goalText}
                onChange={(event) => setGoalText(event.target.value)}
                placeholder="add another goal…"
                className={inputClass}
              />
              <button type="button" disabled={busy} onClick={() => void addGoal()} className={buttonClass}>
                + goal
              </button>
            </div>
            <div className="space-y-1">
              {goals.length === 0 && <div className="text-[#71717a]">no goals yet</div>}
              {goals.map((goal) => (
                <button
                  key={goal.id}
                  type="button"
                  onClick={() => setSelectedId(goal.id)}
                  className="w-full text-left border border-[#e5e5e5] dark:border-[#1a1a1e] px-2 py-1 hover:border-[#16a34a] dark:hover:border-[#4ade80]"
                >
                  <span className={`inline-block mr-1.5 px-1 border text-[11px] uppercase ${stateClass(goal.state)}`}>
                    {goal.state || 'open'}
                  </span>
                  <span className="text-[#18181b] dark:text-[#f4f4f5]">{goal.label}</span>
                  <span className="ml-1.5 text-[#71717a]">
                    {provenBy(goal).length} proving evidence
                  </span>
                </button>
              ))}
            </div>
          </section>

          <section className="border border-[#e5e5e5] dark:border-[#1a1a1e] bg-white/40 dark:bg-[#09090b] p-3 space-y-2">
            <h2 className="uppercase tracking-wider text-[#71717a]">2 · planner intents</h2>
            <textarea
              rows={2}
              value={intentText}
              onChange={(event) => setIntentText(event.target.value)}
              placeholder="test X because Y — one direction to explore"
              className={areaClass}
            />
            <div className="grid grid-cols-2 gap-1">
              <select
                value={intentAssignee}
                onChange={(event) => setIntentAssignee(event.target.value)}
                className={inputClass}
              >
                <option value="">assign worker…</option>
                {Object.values(agents)
                  .filter(
                    (agent) =>
                      agent.nick !== 'admin' &&
                      agent.programs.includes(channelId)
                  )
                  .map((agent) => (
                    <option key={agent.nick} value={agent.nick}>
                      {agent.nick}
                    </option>
                  ))}
              </select>
              <select
                value={intentPriority}
                onChange={(event) => setIntentPriority(event.target.value)}
                className={inputClass}
              >
                {[10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((priority) => (
                  <option key={priority} value={priority}>
                    priority {priority}
                  </option>
                ))}
              </select>
            </div>
            <select
              value={intentDerivedFrom}
              onChange={(event) => setIntentDerivedFrom(event.target.value)}
              className={inputClass}
            >
              <option value="">derived from… optional</option>
              {nodesForDerivation.map((node) => (
                <option key={node.id} value={node.id}>
                  [{node.kind}] {node.label}
                </option>
              ))}
            </select>
            <button type="button" disabled={busy} onClick={() => void addIntent()} className={primaryButtonClass}>
              add intent
            </button>
            <div className="space-y-1">
              {intents.length === 0 && <div className="text-[#71717a]">no intents yet</div>}
              {intents
                .slice()
                .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
                .map((intent) => (
                  <div
                    key={intent.id}
                    onClick={() => setSelectedId(intent.id)}
                    className="border border-[#e5e5e5] dark:border-[#1a1a1e] px-2 py-1 space-y-1 cursor-pointer hover:border-[#16a34a] dark:hover:border-[#4ade80]"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className={`px-1 border text-[11px] uppercase ${stateClass(intent.state)}`}>
                        {intent.state || 'open'}
                      </span>
                      <span className="text-[#18181b] dark:text-[#f4f4f5]">{intent.label}</span>
                      <span className="text-[#71717a]">p{intent.priority ?? 5}</span>
                      {intent.assignee && (
                        <span style={{ color: nickColor(intent.assignee) }}>
                          @{intent.assignee}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1" onClick={(event) => event.stopPropagation()}>
                      <button type="button" disabled={busy} onClick={() => void claimIntent(intent)} className={buttonClass}>
                        claim
                      </button>
                      <button type="button" disabled={busy} onClick={() => void setIntentState(intent, 'done')} className={buttonClass}>
                        done
                      </button>
                      <button type="button" disabled={busy} onClick={() => void setIntentState(intent, 'blocked')} className={buttonClass}>
                        blocked
                      </button>
                    </div>
                  </div>
                ))}
            </div>
          </section>

          <section className="border border-[#e5e5e5] dark:border-[#1a1a1e] bg-white/40 dark:bg-[#09090b] p-3 space-y-2">
            <h2 className="uppercase tracking-wider text-[#71717a]">3 · worker results</h2>
            <input
              value={factLabel}
              onChange={(event) => setFactLabel(event.target.value)}
              placeholder="observation or conclusion"
              className={inputClass}
            />
            <textarea
              rows={3}
              value={factEvidence}
              onChange={(event) => setFactEvidence(event.target.value)}
              placeholder="raw command / request / response used to prove this fact"
              className={areaClass}
            />
            <div className="grid grid-cols-2 gap-1">
              <select
                value={factKind}
                onChange={(event) =>
                  setFactKind(event.target.value as 'fact' | 'negative-test' | 'hypothesis')
                }
                className={inputClass}
              >
                <option value="fact">fact · confirmed</option>
                <option value="negative-test">negative test · ruled out</option>
                <option value="hypothesis">hypothesis · unverified</option>
              </select>
              <select
                value={factIntentId}
                onChange={(event) => setFactIntentId(event.target.value)}
                className={inputClass}
              >
                <option value="">yielded from intent…</option>
                {intents.map((intent) => (
                  <option key={intent.id} value={intent.id}>
                    {intent.label}
                  </option>
                ))}
              </select>
            </div>
            <button type="button" disabled={busy} onClick={() => void addFact()} className={primaryButtonClass}>
              record result
            </button>
            <div className="space-y-1">
              {[...facts, ...hypotheses].length === 0 && (
                <div className="text-[#71717a]">no facts yet</div>
              )}
              {[...hypotheses, ...facts].map((node) => (
                <button
                  key={node.id}
                  type="button"
                  onClick={() => setSelectedId(node.id)}
                  className="w-full text-left border border-[#e5e5e5] dark:border-[#1a1a1e] px-2 py-1 hover:border-[#16a34a] dark:hover:border-[#4ade80]"
                >
                  <span className={`inline-block mr-1.5 px-1 border text-[11px] uppercase ${stateClass(node.state)}`}>
                    {node.kind}
                  </span>
                  <span className="text-[#18181b] dark:text-[#f4f4f5]">{node.label}</span>
                  <span className="ml-1.5 text-[#71717a]">
                    {relationIn(node.id, 'yields').length} intent link(s)
                  </span>
                </button>
              ))}
            </div>
          </section>

          <section className="border border-[#e5e5e5] dark:border-[#1a1a1e] bg-white/40 dark:bg-[#09090b] p-3 space-y-2">
            <h2 className="uppercase tracking-wider text-[#71717a]">4 · prove goals & findings</h2>
            <select
              value={proofGoalId}
              onChange={(event) => setProofGoalId(event.target.value)}
              className={inputClass}
            >
              <option value="">select goal…</option>
              {goals.map((goal) => (
                <option key={goal.id} value={goal.id}>
                  {goal.label}
                </option>
              ))}
            </select>
            <select
              value={proofEvidenceId}
              onChange={(event) => setProofEvidenceId(event.target.value)}
              className={inputClass}
            >
              <option value="">select evidence fact/finding…</option>
              {evidenceNodes.map((node) => (
                <option key={node.id} value={node.id}>
                  [{node.kind}] {node.label}
                </option>
              ))}
            </select>
            <button type="button" disabled={busy} onClick={() => void proveGoal()} className={primaryButtonClass}>
              prove goal with evidence
            </button>
            <button type="button" disabled={busy} onClick={onOpenReports} className={buttonClass}>
              file confirmed finding →
            </button>
            <div className="space-y-1">
              {findings.length === 0 && <div className="text-[#71717a]">no confirmed findings yet</div>}
              {findings.map((node) => (
                <button
                  key={node.id}
                  type="button"
                  onClick={() => setSelectedId(node.id)}
                  className="w-full text-left border border-[#f87171]/40 px-2 py-1 hover:border-[#f87171]"
                >
                  <span className={`inline-block mr-1.5 px-1 border text-[11px] uppercase ${stateClass(node.state || 'confirmed')}`}>
                    {node.kind}
                  </span>
                  <span className="text-[#18181b] dark:text-[#f4f4f5]">{node.label}</span>
                </button>
              ))}
            </div>
          </section>

          <section className="border border-[#e5e5e5] dark:border-[#1a1a1e] bg-white/40 dark:bg-[#09090b] p-3 space-y-2">
            <h2 className="uppercase tracking-wider text-[#71717a]">5 · hints & digests</h2>
            <div className="flex gap-1">
              <input
                value={hintText}
                onChange={(event) => setHintText(event.target.value)}
                placeholder="hint for the next planner round…"
                className={inputClass}
              />
              <button type="button" disabled={busy} onClick={() => void addHint()} className={buttonClass}>
                + hint
              </button>
            </div>
            {hints.length === 0 ? (
              <div className="text-[#71717a]">no hints stored</div>
            ) : (
              hints.map((hint) => (
                <button
                  key={hint.id}
                  type="button"
                  onClick={() => setSelectedId(hint.id)}
                  className="w-full text-left text-[#b45309] dark:text-[#fbbf24] border border-[#f59e0b]/30 px-2 py-1"
                >
                  {hint.label}
                </button>
              ))
            )}
            <textarea
              rows={2}
              value={digestText}
              onChange={(event) => setDigestText(event.target.value)}
              placeholder="digest: compress cold intents/facts without deleting them"
              className={areaClass}
            />
            <button type="button" disabled={busy} onClick={() => void addDigest()} className={buttonClass}>
              digest cold branches
            </button>
            {digests.length > 0 && (
              <div className="space-y-1">
                {digests.map((digest) => (
                  <button
                    key={digest.id}
                    type="button"
                    onClick={() => setSelectedId(digest.id)}
                    className="w-full text-left text-[#475569] dark:text-[#94a3b8] border border-[#94a3b8]/30 px-2 py-1"
                  >
                    {digest.label} · covers {relationOut(digest.id, 'covers').length}
                  </button>
                ))}
              </div>
            )}
          </section>

          <section className="border border-[#e5e5e5] dark:border-[#1a1a1e] bg-white/40 dark:bg-[#09090b] p-3 space-y-2">
            <h2 className="uppercase tracking-wider text-[#71717a]">selected node</h2>
            {!selected ? (
              <div className="text-[#71717a]">click a flow card to inspect it</div>
            ) : (
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="px-1 border text-[11px] uppercase text-[#71717a]">{selected.kind}</span>
                  {selected.state && (
                    <span className={`px-1 border text-[11px] uppercase ${stateClass(selected.state)}`}>
                      {selected.state}
                    </span>
                  )}
                  {selected.priority !== undefined && (
                    <span className="text-[#71717a]">p{selected.priority}</span>
                  )}
                  {selected.assignee && (
                    <span style={{ color: nickColor(selected.assignee) }}>@{selected.assignee}</span>
                  )}
                </div>
                <div className="text-[#18181b] dark:text-[#f4f4f5]">{selected.label}</div>
                {selected.notes && (
                  <div className="text-[#52525b] dark:text-[#a1a1aa] whitespace-pre-wrap max-h-48 overflow-y-auto">
                    {selected.notes}
                  </div>
                )}
                <div className="text-[#71717a] text-[12px]">
                  in: {edges.filter((edge) => edge.to === selected.id).length} · out:{' '}
                  {edges.filter((edge) => edge.from === selected.id).length} · by {selected.createdBy}
                </div>
                {FLOW_STATES[selected.kind] && (
                  <div className="space-y-1 border-t border-[#e5e5e5] dark:border-[#1a1a1e] pt-1">
                    <div className="text-[11px] uppercase tracking-wider text-[#71717a]">
                      state
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {FLOW_STATES[selected.kind]!.map((state) => (
                        <button
                          key={state}
                          type="button"
                          disabled={busy || selected.state === state}
                          onClick={() => void setNodeState(selected, state)}
                          className={`px-1.5 py-0.5 border text-[11px] uppercase disabled:opacity-40 ${stateClass(state)}`}
                        >
                          {state}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <button type="button" onClick={onOpenGraph} className={buttonClass}>
                  refine / edit in attack map
                </button>
              </div>
            )}
          </section>
        </div>

        <div className="text-[12px] text-[#71717a] border-t border-[#e5e5e5] dark:border-[#1a1a1e] pt-2">
          Every flow node is stored in the same shared engagement graph with attribution. Start is the
          origin record; goals are deliverables; hints steer but do not execute; facts include negative
          results; vulnerabilities need reproducible evidence; digests compress cold history without
          deleting it.
        </div>
      </div>
    </div>
  );
}
