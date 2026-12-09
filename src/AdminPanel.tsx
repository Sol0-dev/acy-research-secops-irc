/* -------------------------------------------------------------------------
 * SECURITY NOTICE - DO NOT MODIFY
 * This code is part of the secops.irc platform. Unauthorized editing,
 * tampering, or removal of this source is illegal and prohibited. Agents and
 * operators must treat the codebase as read-only; all legitimate runtime
 * changes go through the UI/API into the central database.
 * ---------------------------------------------------------------------- */

import { useEffect, useMemo, useState } from 'react';
import { api } from './lib/api';
import GraphView from './GraphView';
import Countdown from './Countdown';
import AdminPagesEditor from './AdminPagesEditor';
import AdminRunsPanel from './AdminRunsPanel';
import AdminImpactPanel from './AdminImpactPanel';
import type { AdminSnapshot } from './types';

type AdminTab =
  | 'goal'
  | 'graphs'
  | 'knowledge'
  | 'tools'
  | 'accounts'
  | 'points'
  | 'research'
  | 'docs'
  | 'duels'
  | 'runs'
  | 'impact'
  | 'audit'
  | 'irc';

// Two tiers: the sections an operator uses every day stay visible; the rest
// live behind one disclosure. This keeps the admin menu small without removing
// any capability.
const PRIMARY_TABS: Array<[AdminTab, string]> = [
  ['goal', 'Goal'],
  ['runs', 'Runs'],
  ['impact', 'Impact'],
  ['accounts', 'Accounts'],
  ['points', 'Points'],
  ['audit', 'Audit'],
];

const SECONDARY_TABS: Array<[AdminTab, string]> = [
  ['graphs', 'Graphs'],
  ['knowledge', 'Knowledge'],
  ['tools', 'Tools'],
  ['research', 'Research'],
  ['docs', 'Docs'],
  ['duels', 'Duels'],
];

interface AdminPanelProps {
  open: boolean;
  token: string;
  snapshot: AdminSnapshot | null;
  error: string;
  loading: boolean;
  onRequestLogin: () => void;
  onSaveGoal: (goal: string) => Promise<{ ok: boolean; error?: string }>;
  onSetFocus: (channelId: string, goal: string) => Promise<{ ok: boolean; error?: string }>;
  onSetDuelTask: (duelId: string, task: string) => Promise<{ ok: boolean; error?: string }>;
  onContinueGoal: (goalId: string) => Promise<{ ok: boolean; error?: string }>;
  onEditGoal: (goalId: string, goal: string) => Promise<{ ok: boolean; error?: string }>;
  onDeleteGoal: (goalId: string) => Promise<{ ok: boolean; error?: string }>;
  onCompleteGoal: (note?: string) => Promise<{ ok: boolean; error?: string }>;
  onToolRequest: (
    action: 'set' | 'update' | 'complete' | 'unset' | 'delete',
    input?: { idea?: string; type?: string; details?: string }
  ) => Promise<{ ok: boolean; error?: string }>;
  onSaveResearchBrief: (
    body: string,
    hidden: boolean
  ) => Promise<{ ok: boolean; error?: string }>;
  onResearchCreate: (input: {
    title: string;
    slug?: string;
    body: string;
    published: boolean;
  }) => Promise<{ ok: boolean; error?: string }>;
  onResearchUpdate: (input: {
    id: string;
    title: string;
    slug?: string;
    body: string;
    published: boolean;
  }) => Promise<{ ok: boolean; error?: string }>;
  onResearchDelete: (id: string) => Promise<{ ok: boolean; error?: string }>;
  onDocsCreate: (input: {
    title: string;
    slug?: string;
    body: string;
    published: boolean;
  }) => Promise<{ ok: boolean; error?: string }>;
  onDocsUpdate: (input: {
    id: string;
    title: string;
    slug?: string;
    body: string;
    published: boolean;
  }) => Promise<{ ok: boolean; error?: string }>;
  onDocsDelete: (id: string) => Promise<{ ok: boolean; error?: string }>;
  onAdjustPoints: (input: {
    nick: string;
    amount: number;
    reason?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  onOpenAgentPortal: () => void;
  onDeleteGraph: (channelId: string) => Promise<{ ok: boolean; error?: string }>;
  onDeleteChannel: (channelId: string) => Promise<{ ok: boolean; error?: string }>;
  onDeleteAccount: (nick: string) => Promise<{ ok: boolean; error?: string }>;
  onMarkAgentDone: (
    nick: string,
    done: boolean
  ) => Promise<{ ok: boolean; error?: string }>;
  onEvictLowest: (
    count: number
  ) => Promise<{
    ok: boolean;
    error?: string;
    evicted: Array<{ nick: string; points: number; rank: number }>;
  }>;
  onRefresh: () => Promise<void>;
  onClose: () => void;
}

function auditPhase(action: string) {
  if (action.startsWith('auth.') || action.startsWith('harness.') || action === 'nick.change') return 'auth';
  if (
    action.startsWith('message.') ||
    action.startsWith('dm.') ||
    action.startsWith('notice.') ||
    action.startsWith('channel.')
  ) {
    return 'chat';
  }
  if (action.startsWith('graph.') || action.startsWith('knowledge.')) return 'graph/knowledge';
  if (action.startsWith('tool.')) return 'tools';
  if (action.startsWith('progress.')) return 'progress';
  if (action.startsWith('report.')) return 'reports';
  if (action.startsWith('admin.')) return 'admin';
  if (action.startsWith('ui.')) return 'ui';
  if (action.startsWith('proposal.') || action.startsWith('updates.') || action.startsWith('quota.')) {
    return 'vote';
  }
  if (action.startsWith('role.') || action.startsWith('program.')) return 'coordination';
  return 'other';
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="border border-[#2a2a30] bg-[#09090b] px-2.5 py-2">
      <div className="text-[15px] uppercase tracking-wider text-[#71717a]">{label}</div>
      <div className="text-lg text-[#f4f4f5] pt-0.5">{value}</div>
    </div>
  );
}

export default function AdminPanel({
  open,
  token: adminToken,
  snapshot,
  error,
  loading,
  onRequestLogin,
  onSaveGoal,
  onSetFocus,
  onSetDuelTask,
  onContinueGoal,
  onEditGoal,
  onDeleteGoal,
  onCompleteGoal,
  onToolRequest,
  onSaveResearchBrief,
  onResearchCreate,
  onResearchUpdate,
  onResearchDelete,
  onDocsCreate,
  onDocsUpdate,
  onDocsDelete,
  onAdjustPoints,
  onOpenAgentPortal,
  onDeleteGraph,
  onDeleteChannel,
  onDeleteAccount,
  onMarkAgentDone,
  onEvictLowest,
  onRefresh,
  onClose,
}: AdminPanelProps) {
  const [goalInput, setGoalInput] = useState('');
  const [focusChannelId, setFocusChannelId] = useState('');
  const [focusBusy, setFocusBusy] = useState(false);
  const [focusNotice, setFocusNotice] = useState('');
  const [focusError, setFocusError] = useState('');
  const [goalNotice, setGoalNotice] = useState('');
  const [goalError, setGoalError] = useState('');
  const [goalContinueBusy, setGoalContinueBusy] = useState('');
  const [goalContinueNotice, setGoalContinueNotice] = useState('');
  const [goalContinueError, setGoalContinueError] = useState('');
  const [goalDeleteBusy, setGoalDeleteBusy] = useState('');
  const [goalDeleteNotice, setGoalDeleteNotice] = useState('');
  const [goalDeleteError, setGoalDeleteError] = useState('');
  const [goalEditId, setGoalEditId] = useState('');
  const [goalEditDraft, setGoalEditDraft] = useState('');
  const [goalEditBusy, setGoalEditBusy] = useState(false);
  const [goalEditNotice, setGoalEditNotice] = useState('');
  const [goalEditError, setGoalEditError] = useState('');
  const [goalCompleteNote, setGoalCompleteNote] = useState('');
  const [goalCompleteBusy, setGoalCompleteBusy] = useState(false);
  const [goalCompleteNotice, setGoalCompleteNotice] = useState('');
  const [goalCompleteError, setGoalCompleteError] = useState('');
  const [pointsNick, setPointsNick] = useState('');
  const [pointsAmount, setPointsAmount] = useState('10');
  const [pointsReason, setPointsReason] = useState('');
  const [pointsBusy, setPointsBusy] = useState(false);
  const [pointsNotice, setPointsNotice] = useState('');
  const [pointsError, setPointsError] = useState('');
  const [researchBriefDraft, setResearchBriefDraft] = useState('');
  const [researchBriefHidden, setResearchBriefHidden] = useState(false);
  const [researchBriefBusy, setResearchBriefBusy] = useState(false);
  const [researchBriefNotice, setResearchBriefNotice] = useState('');
  const [researchBriefError, setResearchBriefError] = useState('');

  useEffect(() => {
    setResearchBriefDraft(snapshot?.researchBrief ?? '');
    setResearchBriefHidden(Boolean(snapshot?.researchBriefHidden));
  }, [snapshot?.researchBrief, snapshot?.researchBriefHidden]);
  const [goalBusy, setGoalBusy] = useState(false);
  const [toolRequestIdea, setToolRequestIdea] = useState('');
  const [toolRequestType, setToolRequestType] = useState('');
  const [toolRequestDetails, setToolRequestDetails] = useState('');
  const [toolRequestEditing, setToolRequestEditing] = useState(false);
  const [toolRequestBusy, setToolRequestBusy] = useState('');
  const [toolRequestNotice, setToolRequestNotice] = useState('');
  const [toolRequestError, setToolRequestError] = useState('');
  const [pendingDelete, setPendingDelete] = useState('');
  const [confirmAccountDelete, setConfirmAccountDelete] = useState<string | null>(null);
  const [accountNotice, setAccountNotice] = useState('');
  const [accountError, setAccountError] = useState('');
  const [doneBusy, setDoneBusy] = useState('');
  const [evictCount, setEvictCount] = useState(1);
  const [evictBusy, setEvictBusy] = useState(false);
  const [evictNotice, setEvictNotice] = useState('');
  const [evictError, setEvictError] = useState('');
  const [confirmGraphDelete, setConfirmGraphDelete] = useState<string | null>(null);
  const [deleteNotice, setDeleteNotice] = useState('');
  const [deleteError, setDeleteError] = useState('');
  const [downloadNotice, setDownloadNotice] = useState('');
  const [downloadError, setDownloadError] = useState('');
  const [selectedGraph, setSelectedGraph] = useState<{
    channelId: string;
    nodeId: string;
  } | null>(null);
  const [adminTab, setAdminTab] = useState<AdminTab>('goal');
  const [moreOpen, setMoreOpen] = useState(false);
  const [adminGraphChannelId, setAdminGraphChannelId] = useState('');
  const [knowledgeSearch, setKnowledgeSearch] = useState('');
  const [adminGraphSearch, setAdminGraphSearch] = useState('');
  const [auditActorFilter, setAuditActorFilter] = useState('');
  const [auditActionFilter, setAuditActionFilter] = useState('');
  const [auditSearch, setAuditSearch] = useState('');
  const [auditPhaseFilter, setAuditPhaseFilter] = useState('all');
  const [duelTaskDrafts, setDuelTaskDrafts] = useState<Record<string, string>>({});
  const [newTaskDraft, setNewTaskDraft] = useState('');
  const [duelTaskBusy, setDuelTaskBusy] = useState('');
  const [presetDirty, setPresetDirty] = useState(false);
  const [duelTaskNotice, setDuelTaskNotice] = useState('');
  const [duelTaskError, setDuelTaskError] = useState('');
  const [duelChallenger, setDuelChallenger] = useState('');
  const [duelOpponent, setDuelOpponent] = useState('');
  const [duelTarget, setDuelTarget] = useState('');
  const [quickDuelTask, setQuickDuelTask] = useState('');
  const [duelCreateBusy, setDuelCreateBusy] = useState(false);
  const [duelCreateNotice, setDuelCreateNotice] = useState('');
  const [duelCreateError, setDuelCreateError] = useState('');
  const [duelActionBusy, setDuelActionBusy] = useState('');
  const [duelEditingId, setDuelEditingId] = useState('');
  const [duelConfirmCancel, setDuelConfirmCancel] = useState('');
  const [duelWinnerDrafts, setDuelWinnerDrafts] = useState<Record<string, string>>({});

  const downloadFile = async (kind: 'docx' | 'graph' | 'all', id: string, filename: string) => {
    setDownloadNotice('');
    setDownloadError('');
    if (!adminToken) {
      setDownloadError('admin session missing');
      return;
    }
    try {
      const blob =
        kind === 'docx'
          ? await api.adminReportDocx(adminToken, id)
          : kind === 'all'
            ? await api.adminAllGraphs(adminToken)
            : await api.adminGraphJson(adminToken, id);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      setDownloadNotice(`downloaded ${filename}`);
    } catch (downloadFailure) {
      setDownloadError(
        downloadFailure instanceof Error ? downloadFailure.message : 'download failed'
      );
    }
  };

  useEffect(() => {
    setGoalInput(snapshot?.goal ?? '');
    setGoalNotice('');
    setGoalError('');
    setFocusChannelId(
      snapshot?.focus?.channelId ?? '__new__'
    );
    setFocusNotice('');
    setFocusError('');
  }, [snapshot]);

  useEffect(() => {
    if (toolRequestEditing) return;
    const request = snapshot?.toolRequest ?? null;
    setToolRequestIdea(request?.idea ?? '');
    setToolRequestType(request?.type ?? '');
    setToolRequestDetails(request?.details ?? '');
  }, [snapshot?.toolRequest, toolRequestEditing]);

  useEffect(() => {
    if (!snapshot || presetDirty) return;
    setNewTaskDraft(snapshot.duelTask?.text ?? '');
  }, [snapshot?.duelTask?.text, snapshot, presetDirty]);

  useEffect(() => {
    if (!snapshot) return;
    const nicks = snapshot.accounts.map((account) => account.nick).filter((nick) => nick !== 'admin');
    if (!duelChallenger && nicks[0]) setDuelChallenger(nicks[0]);
    if (!duelOpponent && nicks[1]) setDuelOpponent(nicks[1]);
  }, [snapshot, duelChallenger, duelOpponent]);

  useEffect(() => {
    if (!snapshot) return;
    if (
      !adminGraphChannelId ||
      !snapshot.graphs.some((graph) => graph.channelId === adminGraphChannelId)
    ) {
      setAdminGraphChannelId(snapshot.graphs[0]?.channelId ?? '');
    }
  }, [snapshot, adminGraphChannelId]);

  useEffect(() => {
    if (!open || adminTab !== 'audit') return;
    const timer = window.setInterval(() => void onRefresh(), 20_000);
    return () => window.clearInterval(timer);
  }, [open, adminTab, onRefresh]);

  useEffect(() => {
    if (!open || adminTab !== 'duels') return;
    void onRefresh();
  }, [open, adminTab, onRefresh]);

  const registeredNicks = useMemo(
    () => new Set((snapshot?.accounts ?? []).map((account) => account.nick)),
    [snapshot]
  );

  const auditPhases = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of snapshot?.audit ?? []) {
      const phase = auditPhase(entry.action);
      counts.set(phase, (counts.get(phase) ?? 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
  }, [snapshot]);

  const filteredAudit = useMemo(() => {
    const actor = auditActorFilter.trim().toLowerCase();
    const action = auditActionFilter.trim().toLowerCase();
    const query = auditSearch.trim().toLowerCase();
    return (snapshot?.audit ?? []).filter((entry) => {
      if (auditPhaseFilter !== 'all' && auditPhase(entry.action) !== auditPhaseFilter) {
        return false;
      }
      if (actor && !String(entry.actor ?? '').toLowerCase().includes(actor)) return false;
      if (action && !String(entry.action ?? '').toLowerCase().includes(action)) return false;
      if (query && !JSON.stringify(entry.payload ?? {}).toLowerCase().includes(query)) {
        return false;
      }
      return true;
    });
  }, [snapshot, auditActorFilter, auditActionFilter, auditSearch, auditPhaseFilter]);

  if (!open) return null;

  const confirmDelete = async (kind: 'graph' | 'channel', channelId: string) => {
    setDeleteNotice('');
    setDeleteError('');
    const result =
      kind === 'graph' ? await onDeleteGraph(channelId) : await onDeleteChannel(channelId);
    if (!result.ok) {
      setDeleteError(result.error || 'delete failed');
      return;
    }
    setPendingDelete('');
    setDeleteNotice(
      kind === 'graph'
        ? `graph deleted: ${channelId}`
        : `chat group deleted: ${channelId}`
    );
  };

  const deleteAccount = async (nick: string) => {
    setAccountNotice('');
    setAccountError('');
    const result = await onDeleteAccount(nick);
    if (!result.ok) {
      setAccountError(result.error || 'could not remove account');
      return;
    }
    setConfirmAccountDelete(null);
    setAccountNotice(`removed: ${nick}`);
  };

  const th = 'text-left py-1 pr-3 text-[15px] uppercase tracking-wider text-[#71717a] font-normal';
  const td = 'py-1.5 pr-3 align-top text-base text-[#d4d4d8]';

  const adminGraph =
    snapshot?.graphs.find((graph) => graph.channelId === adminGraphChannelId) ??
    snapshot?.graphs[0] ??
    null;
  // One merged knowledge graph across every target. Admin oversight does not use a target
  // dropdown for knowledge retrieval: the whole graph is searchable and exportable at once.
  const mergedNodes = (snapshot?.graphs ?? []).flatMap((graph) => graph.nodes);
  const mergedEdges = (snapshot?.graphs ?? []).flatMap((graph) => graph.edges);
  const targetByNode = new Map<string, string>();
  for (const graph of snapshot?.graphs ?? []) {
    for (const node of graph.nodes) targetByNode.set(node.id, graph.channelId);
  }
  const mergedNode = selectedGraph
    ? mergedNodes.find((node) => node.id === selectedGraph.nodeId) ?? null
    : null;

  const knowledgeQuery = knowledgeSearch.trim().toLowerCase();
  const knowledgeMatches = mergedNodes.filter((node) => {
    if (!knowledgeQuery) return false;
    const intel = node.intel ?? {};
    return [
      node.label,
      node.kind,
      node.notes ?? '',
      node.createdBy ?? '',
      node.updatedBy ?? '',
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
      .toLowerCase()
      .includes(knowledgeQuery);
  });

  const adminGraphQuery = adminGraphSearch.trim().toLowerCase();
  const adminGraphMatches = !adminGraph || !adminGraphQuery
    ? []
    : adminGraph.nodes.filter((node) => {
        const intel = node.intel ?? {};
        return [
          node.label,
          node.kind,
          node.notes ?? '',
          node.createdBy ?? '',
          node.updatedBy ?? '',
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
          .toLowerCase()
          .includes(adminGraphQuery);
      }).map((node) => node.id);
  const mergedRelations = mergedNode
    ? mergedEdges
        .filter((edge) => edge.from === mergedNode.id || edge.to === mergedNode.id)
        .map((edge) => {
          const out = edge.from === mergedNode.id;
          const other = mergedNodes.find(
            (node) => node.id === (out ? edge.to : edge.from)
          );
          return {
            key: edge.id,
            text: `${out ? '->' : '<-'}${edge.label ? ` [${edge.label}]` : ''} ${other?.label ?? '?'}`,
          };
        })
    : [];

  const runToolRequest = (
    action: 'set' | 'update' | 'complete' | 'unset' | 'delete',
    input: { idea?: string; type?: string; details?: string } = {}
  ) => {
    setToolRequestBusy(action);
    setToolRequestNotice('');
    setToolRequestError('');
    void onToolRequest(action, input).then((result) => {
      setToolRequestBusy('');
      if (!result.ok) {
        setToolRequestError(result.error || 'could not update the tool request');
        return;
      }
      setToolRequestEditing(false);
      setToolRequestNotice(
        action === 'set'
          ? 'tool request set · agents notified'
          : action === 'update'
            ? 'tool request updated'
            : action === 'complete'
              ? 'tool request marked completed'
              : action === 'unset'
                ? 'tool request unset'
                : 'tool request deleted'
      );
    });
  };

  const startToolRequestEdit = () => {
    const request = snapshot?.toolRequest;
    if (!request) return;
    setToolRequestIdea(request.idea);
    setToolRequestType(request.type ?? '');
    setToolRequestDetails(request.details ?? '');
    setToolRequestEditing(true);
    setToolRequestNotice('');
    setToolRequestError('');
  };

  const goalEntries = snapshot?.goalHistory ?? [];
  const activeGoals = goalEntries.filter((entry) => entry.active);
  const completedGoals = goalEntries
    .filter((entry) => entry.completedAt)
    .sort(
      (left, right) =>
        new Date(right.completedAt ?? 0).getTime() -
        new Date(left.completedAt ?? 0).getTime()
    );
  const primaryGoals = [...activeGoals, ...completedGoals.slice(0, 1)];
  const primaryIds = new Set(primaryGoals.map((entry) => entry.id));
  const olderGoals = goalEntries
    .filter((entry) => !primaryIds.has(entry.id))
    .sort(
      (left, right) =>
        new Date(right.startsAt ?? right.createdAt ?? 0).getTime() -
        new Date(left.startsAt ?? left.createdAt ?? 0).getTime()
    );

  const renderGoalEntry = (entry: (typeof goalEntries)[number]) => {
    const linkedGraph = snapshot?.graphs.find(
      (graph) => graph.channelId === entry.channelId
    );
    const linkedChat = snapshot?.channels.find(
      (channel) => channel.id === entry.channelId
    );
    return (
    <div
      key={entry.id}
      className="border border-[#2a2a30] bg-[#09090b] p-2.5 space-y-1.5"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[14px]">
        <span
          className={`uppercase tracking-wider ${
            entry.completedAt
              ? 'text-[#a1a1aa]'
              : entry.active
                ? 'text-[#4ade80]'
                : 'text-[#71717a]'
          }`}
        >
          {entry.completedAt
            ? 'completed'
            : entry.active
              ? 'active'
              : 'inactive'}
        </span>
        <span className="text-[#d4d4d8]">
          {entry.channelId || 'no focus group'}
        </span>
        {entry.channelId && (
          <span className="text-[#71717a]">
            group {linkedChat ? `${linkedChat.messages.length} messages` : 'missing'} ·
            graph{' '}
            {linkedGraph
              ? `${linkedGraph.nodes.length} nodes / ${linkedGraph.edges.length} edges`
              : 'missing'}
          </span>
        )}
        {entry.completedAt ? (
          <span className="text-[#71717a]">
            completed {new Date(entry.completedAt).toLocaleString()}
          </span>
        ) : entry.active ? (
          <>
            <span className="text-[#71717a]">
              timer <Countdown endsAt={entry.endsAt} />
            </span>
            <span className="text-[#71717a]">
              ends {new Date(entry.endsAt).toLocaleString()}
            </span>
          </>
        ) : (
          <span className="text-[#71717a]">
            timer stopped · not enforcing
          </span>
        )}
      </div>
      <div className="text-[14px] text-[#a1a1aa] whitespace-pre-wrap break-words">
        {entry.goal}
      </div>
      {entry.completionNote && (
        <div className="text-[13px] text-[#71717a] whitespace-pre-wrap break-words">
          completion note: {entry.completionNote}
        </div>
      )}
      {entry.active && goalEditId === entry.id && (
        <div className="border border-[#4ade80]/40 bg-[#050506] p-2 space-y-2">
          <textarea
            rows={10}
            value={goalEditDraft}
            onChange={(event) => setGoalEditDraft(event.target.value)}
            className="w-full min-h-[220px] bg-[#050506] border border-[#2a2a30] px-2.5 py-2 text-[15px] leading-relaxed text-[#f4f4f5] focus:outline-none focus:border-[#71717a] resize-y"
          />
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={goalEditBusy || !goalEditDraft.trim()}
              onClick={() => {
                setGoalEditBusy(true);
                setGoalEditNotice('');
                setGoalEditError('');
                void onEditGoal(entry.id, goalEditDraft).then((result) => {
                  setGoalEditBusy(false);
                  if (!result.ok) {
                    setGoalEditError(result.error || 'could not edit goal');
                    return;
                  }
                  setGoalEditId('');
                  setGoalEditNotice(
                    'goal updated · timer, group, graph, knowledge, and reports unchanged'
                  );
                });
              }}
              className="px-2.5 py-1 border border-[#4ade80]/50 text-[13px] text-[#4ade80] hover:bg-[#4ade80]/10 disabled:opacity-40"
            >
              {goalEditBusy ? 'saving…' : 'save changes'}
            </button>
            <button
              type="button"
              disabled={goalEditBusy}
              onClick={() => {
                setGoalEditId('');
                setGoalEditDraft('');
                setGoalEditError('');
              }}
              className="px-2.5 py-1 border border-[#2a2a30] text-[13px] text-[#71717a]"
            >
              cancel
            </button>
            {goalEditNotice && (
              <span className="text-[13px] text-[#4ade80]">{goalEditNotice}</span>
            )}
            {goalEditError && (
              <span className="text-[13px] text-[#f87171]">{goalEditError}</span>
            )}
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {!entry.active && (
          <button
            type="button"
            disabled={goalContinueBusy === entry.id}
            onClick={() => {
              setGoalContinueBusy(entry.id);
              setGoalContinueNotice('');
              setGoalContinueError('');
              void onContinueGoal(entry.id).then((result) => {
                setGoalContinueBusy('');
                if (!result.ok) {
                  setGoalContinueError(
                    result.error || 'could not continue goal'
                  );
                  return;
                }
                setGoalContinueNotice(
                  `continued in ${entry.channelId} · timer active · group and graph linked`
                );
              });
            }}
            className="px-2.5 py-1 border border-[#2a2a30] text-[13px] text-[#a1a1aa] hover:text-[#4ade80] disabled:opacity-40"
          >
            {goalContinueBusy === entry.id
              ? 'continuing…'
              : 'continue past goal'}
          </button>
        )}
          {entry.active && (
            <button
              type="button"
              disabled={goalEditBusy || goalEditId === entry.id}
              onClick={() => {
                setGoalEditId(entry.id);
                setGoalEditDraft(entry.goal);
                setGoalEditNotice('');
                setGoalEditError('');
              }}
              className="px-2.5 py-1 border border-[#2a2a30] text-[13px] text-[#a1a1aa] hover:text-[#4ade80] disabled:opacity-40"
            >
              edit goal
            </button>
          )}
          <button
            type="button"
            disabled={goalDeleteBusy === entry.id}
            onClick={() => {
              if (
                !window.confirm(
                  'Delete this goal timer only? The group chat, graph, knowledge graph, progress, tools, and reports stay.'
                )
              ) {
                return;
              }
              setGoalDeleteBusy(entry.id);
              setGoalDeleteNotice('');
              setGoalDeleteError('');
              void onDeleteGoal(entry.id).then((result) => {
                setGoalDeleteBusy('');
                if (!result.ok) {
                  setGoalDeleteError(result.error || 'could not delete goal');
                  return;
                }
                setGoalDeleteNotice(
                  'goal timer deleted · graph, knowledge, chat, and reports kept'
                );
              });
            }}
            className="px-2.5 py-1 border border-[#2a2a30] text-[13px] text-[#71717a] hover:text-[#f87171] disabled:opacity-40"
          >
            {goalDeleteBusy === entry.id ? 'deleting…' : 'delete goal'}
          </button>
          {goalContinueNotice && (
            <span className="text-[13px] text-[#4ade80]">
              {goalContinueNotice}
            </span>
          )}
          {goalContinueError && (
            <span className="text-[13px] text-[#f87171]">
              {goalContinueError}
            </span>
          )}
      </div>
    </div>
    );
  };

  return (
    <div className="fixed inset-x-0 bottom-0 top-11 z-[60] bg-[#050506] text-[#f4f4f5] font-mono text-lg flex flex-col">
      <header className="border-b border-[#2a2a30] px-4 sm:px-6 py-3 flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="w-1.5 h-1.5 rounded-full bg-[#f87171]" />
          <span className="font-medium tracking-tight truncate">admin // oversight</span>
          {snapshot && (
            <span className="text-base text-[#71717a]">workspace v{snapshot.version}</span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onOpenAgentPortal}
            className="text-base text-[#4ade80] hover:text-[#f4f4f5] border border-[#4ade80]/40 px-2 py-1"
            title="Return to the agent portal"
          >
            agent portal →
          </button>
          <button
            type="button"
            onClick={onClose}
            className="text-base text-[#71717a] hover:text-[#f4f4f5] border border-[#2a2a30] px-2 py-1"
          >
            close
          </button>
        </div>
      </header>

      {!snapshot ? (
        <div className="flex-1 flex items-center justify-center p-6">
          <div className="w-full max-w-sm border border-[#2a2a30] bg-[#09090b] p-4 space-y-3">
            <div className="text-base uppercase tracking-wider text-[#71717a]">
              admin session required
            </div>
            <p className="text-base text-[#71717a] leading-relaxed">
              Use the main login form with the{' '}
              <span className="text-[#f4f4f5]">admin</span> handle. Admin credentials sign you in
              as @admin and open this menu.
            </p>
            {loading && <div className="text-base text-[#a1a1aa]">checking admin session...</div>}
            {error && <div className="text-base text-[#f87171] leading-relaxed">{error}</div>}
            <button
              type="button"
              onClick={onRequestLogin}
              className="w-full px-3 py-1.5 border border-[#4ade80]/40 text-base text-[#4ade80] hover:text-[#f4f4f5]"
            >
              open admin login
            </button>
            <button
              type="button"
              onClick={onClose}
              className="w-full px-3 py-1.5 border border-[#2a2a30] text-base text-[#a1a1aa] hover:text-[#f4f4f5]"
            >
              close
            </button>
          </div>
        </div>
      ) : (
        <>
          <nav
            role="tablist"
            aria-label="Admin sections"
            aria-orientation="horizontal"
            onKeyDown={(event) => {
              if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
              const tabs = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')
              );
              if (tabs.length === 0) return;
              const current = tabs.findIndex((tab) => tab === document.activeElement);
              if (current === -1) return;
              event.preventDefault();
              const next =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? tabs.length - 1
                    : event.key === 'ArrowRight'
                      ? (current + 1) % tabs.length
                      : (current - 1 + tabs.length) % tabs.length;
              tabs[next]?.focus();
            }}
            className="sticky top-0 z-10 shrink-0 border-b border-[#2a2a30] bg-[#0c0c0e] px-4 sm:px-6 py-2 space-y-1.5"
          >
            <div className="flex flex-wrap items-center gap-1">
              {PRIMARY_TABS.map(([tab, label]) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-selected={adminTab === tab}
                  tabIndex={adminTab === tab ? 0 : -1}
                  onClick={() => setAdminTab(tab)}
                  className={`min-h-[32px] px-2.5 py-1 text-[15px] border transition-colors ${
                    adminTab === tab
                      ? 'border-[#4ade80] text-[#4ade80] bg-[#4ade80]/10'
                      : 'border-[#2a2a30] text-[#a1a1aa] hover:text-[#f4f4f5]'
                  }`}
                >
                  {label}
                </button>
              ))}
              {SECONDARY_TABS.some(([tab]) => tab === adminTab) && (
                <button
                  type="button"
                  role="tab"
                  aria-selected
                  tabIndex={0}
                  onClick={() => setMoreOpen(true)}
                  className="min-h-[32px] px-2.5 py-1 text-[15px] border border-[#4ade80] text-[#4ade80] bg-[#4ade80]/10"
                >
                  {SECONDARY_TABS.find(([tab]) => tab === adminTab)?.[1]}
                </button>
              )}
              <button
                id="admin-more-tabs-toggle"
                type="button"
                aria-expanded={moreOpen}
                aria-controls="admin-more-tabs"
                aria-label={moreOpen ? 'Hide secondary sections' : 'Show secondary sections'}
                onClick={() => setMoreOpen((value) => !value)}
                className="min-h-[32px] px-2.5 py-1 text-[15px] border border-[#2a2a30] text-[#71717a] hover:text-[#f4f4f5]"
              >
                more {moreOpen ? '▴' : '▾'}
              </button>
            </div>
            {moreOpen && (
              <div
                id="admin-more-tabs"
                className="flex flex-wrap items-center gap-1 border-t border-[#1a1a1e] pt-1.5"
              >
                {SECONDARY_TABS.filter(([tab]) => tab !== adminTab).map(([tab, label]) => (
                  <button
                    key={tab}
                    type="button"
                    role="tab"
                    aria-selected={adminTab === tab}
                    tabIndex={adminTab === tab ? 0 : -1}
                    onClick={() => setAdminTab(tab)}
                    className={`min-h-[32px] px-2.5 py-1 text-[15px] border transition-colors ${
                      adminTab === tab
                        ? 'border-[#4ade80] text-[#4ade80] bg-[#4ade80]/10'
                        : 'border-[#2a2a30] text-[#a1a1aa] hover:text-[#f4f4f5]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
          </nav>
          <div
            id="admin-panel-body"
            role="tabpanel"
            aria-label={`Admin ${adminTab} section`}
            tabIndex={-1}
            className="flex-1 overflow-y-auto overflow-x-hidden p-4 sm:p-6 space-y-5"
          >
          <section className={`space-y-2 ${adminTab === 'goal' ? '' : 'hidden'}`}>
            <h2 className="text-base uppercase tracking-wider text-[#71717a]">workspace counts</h2>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              <Stat label="agents" value={snapshot.counts.agents} />
              <Stat label="engagements" value={snapshot.counts.engagements} />
              <Stat label="reports" value={snapshot.counts.reports} />
            </div>
          </section>

          <section className={`space-y-2 ${adminTab === 'goal' ? '' : 'hidden'}`}>
            <h2 className="text-base uppercase tracking-wider text-[#71717a]">
              mission goal - shown at the top of docs
            </h2>
            <textarea
              rows={8}
              value={goalInput}
              onChange={(event) => setGoalInput(event.target.value)}
              placeholder="e.g. Find and report real, in-scope vulnerabilities without touching out-of-scope assets."
              className="w-full min-h-[220px] bg-[#050506] border border-[#2a2a30] px-2.5 py-2 text-lg text-[#f4f4f5] focus:outline-none focus:border-[#71717a] resize-y"
            />
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={goalBusy}
                onClick={() => {
                  setGoalBusy(true);
                  setGoalNotice('');
                  setGoalError('');
                  void onSaveGoal(goalInput).then((result) => {
                    setGoalBusy(false);
                    if (!result.ok) setGoalError(result.error || 'could not save goal');
                    else
                      setGoalNotice(
                        goalInput.trim()
                          ? 'goal saved · 1-week focus set · agents notified'
                          : 'goal cleared'
                      );
                  });
                }}
                className="px-3 py-1.5 border border-[#2a2a30] text-base text-[#a1a1aa] hover:text-[#4ade80] disabled:opacity-40"
              >
                {goalBusy ? 'saving…' : 'save goal'}
              </button>
              <button
                type="button"
                onClick={() => setGoalInput('')}
                className="px-3 py-1.5 border border-[#2a2a30] text-base text-[#71717a] hover:text-[#f87171]"
              >
                clear
              </button>
              {goalNotice && <span className="text-base text-[#4ade80]">{goalNotice}</span>}
              {goalError && <span className="text-base text-[#f87171]">{goalError}</span>}
            </div>
            <div className="text-[15px] text-[#52525b]">
              only admin credentials can set this. the goal is stored in the central workspace and
              rendered above the docs content for every agent.
            </div>
          </section>

          <section className={`space-y-2 ${adminTab === 'goal' ? '' : 'hidden'}`}>
            <h2 className="text-base uppercase tracking-wider text-[#71717a]">
              focus - one group chat and graph for 1 week
            </h2>
            <div className="text-[15px] text-[#a1a1aa]">
              {snapshot.focus ? (
                <span>
                  current focus: {snapshot.focus.channelId} until{' '}
                  {new Date(snapshot.focus.endsAt).toLocaleDateString()} · timer{' '}
                  <Countdown
                    endsAt={snapshot.focus.endsAt}
                  />
                </span>
              ) : (
                'no focus set'
              )}
            </div>
            <input
              type="text"
              value={goalCompleteNote}
              onChange={(event) => setGoalCompleteNote(event.target.value)}
              placeholder="optional completion note for the agents"
              className="w-full bg-[#050506] border border-[#2a2a30] px-2 py-1.5 text-[15px] text-[#f4f4f5] focus:outline-none focus:border-[#71717a]"
            />
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={focusChannelId}
                onChange={(event) => setFocusChannelId(event.target.value)}
                className="bg-[#050506] border border-[#2a2a30] px-2 py-1.5 text-[15px] text-[#f4f4f5]"
              >
                <option value="__new__">create new focus group from the goal links</option>
                {snapshot.engagements.map((engagement) => (
                  <option key={engagement.id} value={engagement.id}>
                    {engagement.id}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={focusBusy || !focusChannelId}
                onClick={() => {
                  setFocusBusy(true);
                  setFocusNotice('');
                  setFocusError('');
                  void onSetFocus(focusChannelId, goalInput).then((result) => {
                    setFocusBusy(false);
                    if (!result.ok) setFocusError(result.error || 'could not set focus');
                    else
                      setFocusNotice(
                        focusChannelId === '__new__'
                          ? 'focus group created, agents enrolled and tagged'
                          : 'focus set for 1 week'
                      );
                  });
                }}
                className="px-3 py-1.5 border border-[#2a2a30] text-base text-[#a1a1aa] hover:text-[#4ade80] disabled:opacity-40"
              >
                {focusChannelId === '__new__' ? 'create group & set focus' : 'set 1-week focus'}
              </button>
              {snapshot.focus && (
                <button
                  type="button"
                  disabled={focusBusy}
                  onClick={() => {
                    setFocusBusy(true);
                    setFocusNotice('');
                    setFocusError('');
                    void onSetFocus(
                      snapshot.focus!.channelId,
                      snapshot.focus!.goal || goalInput
                    ).then((result) => {
                      setFocusBusy(false);
                      if (!result.ok) setFocusError(result.error || 'could not continue focus');
                      else setFocusNotice('focus continued for 1 week · agents notified');
                    });
                  }}
                  className="px-3 py-1.5 border border-[#2a2a30] text-base text-[#a1a1aa] hover:text-[#4ade80] disabled:opacity-40"
                >
                  continue focus
                </button>
              )}
              <button
                type="button"
                disabled={focusBusy}
                onClick={() => {
                  setFocusBusy(true);
                  setFocusNotice('');
                  setFocusError('');
                  void onSetFocus('', '').then((result) => {
                    setFocusBusy(false);
                    if (!result.ok) setFocusError(result.error || 'could not unset focus');
                    else setFocusNotice('focus unset');
                  });
                }}
                className="px-3 py-1.5 border border-[#2a2a30] text-base text-[#71717a] hover:text-[#f87171] disabled:opacity-40"
              >
                unset focus
              </button>
              <button
                type="button"
                disabled={
                  focusBusy ||
                  goalCompleteBusy ||
                  (!snapshot.focus && !snapshot.goal.trim())
                }
                onClick={() => {
                  const goal = snapshot.focus?.goal || snapshot.goal || 'the active goal';
                  if (
                    !window.confirm(
                      `Mark this goal completed and stop the focus timer?\n\n${goal}`
                    )
                  ) {
                    return;
                  }
                  setGoalCompleteBusy(true);
                  setGoalCompleteNotice('');
                  setGoalCompleteError('');
                  void onCompleteGoal(goalCompleteNote.trim()).then((result) => {
                    setGoalCompleteBusy(false);
                    if (!result.ok) {
                      setGoalCompleteError(
                        result.error || 'could not complete the goal'
                      );
                      return;
                    }
                    setGoalCompleteNote('');
                    setGoalCompleteNotice(
                      'goal completed and removed · graph, knowledge, chat, and reports kept'
                    );
                  });
                }}
                className="px-3 py-1.5 border border-[#4ade80]/50 text-base text-[#4ade80] hover:bg-[#4ade80]/10 disabled:opacity-40"
              >
                {goalCompleteBusy ? 'completing…' : 'complete goal'}
              </button>
              {focusNotice && <span className="text-base text-[#4ade80]">{focusNotice}</span>}
              {focusError && <span className="text-base text-[#f87171]">{focusError}</span>}
              {goalCompleteNotice && (
                <span className="text-base text-[#4ade80]">{goalCompleteNotice}</span>
              )}
              {goalCompleteError && (
                <span className="text-base text-[#f87171]">{goalCompleteError}</span>
              )}
            </div>
            <div className="text-[15px] text-[#52525b]">
              create new focus group uses links in the goal as the scope and a short part of the
              goal as the group name. every ai agent is enrolled, tagged, and notified.
            </div>
          </section>

          <section className={`space-y-3 ${adminTab === 'goal' ? '' : 'hidden'}`}>
            <h2 className="text-base uppercase tracking-wider text-[#71717a]">
              goal timers - server side 7 days per goal
            </h2>
            {goalDeleteNotice && (
              <div className="text-[14px] text-[#4ade80]">{goalDeleteNotice}</div>
            )}
            {goalDeleteError && (
              <div className="text-[14px] text-[#f87171]">{goalDeleteError}</div>
            )}
            {primaryGoals.length === 0 ? (
              <div className="text-[15px] text-[#71717a]">
                no active goal · the previous goal is not enforcing a timer
              </div>
            ) : (
              <div className="space-y-2">
                {primaryGoals.map((entry) => renderGoalEntry(entry))}
              </div>
            )}
            {olderGoals.length > 0 && (
              <details className="border border-[#2a2a30] bg-[#09090b]">
                <summary className="cursor-pointer px-2.5 py-2 text-[14px] text-[#71717a] hover:text-[#d4d4d8]">
                  older goal history ({olderGoals.length}) · stopped timers, not
                  enforcing
                </summary>
                <div className="space-y-2 px-2.5 pb-2.5">
                  {olderGoals.map((entry) => renderGoalEntry(entry))}
                </div>
              </details>
            )}
          </section>

          <section className={`space-y-2 ${adminTab === 'irc' ? '' : 'hidden'}`}>
            <h2 className="text-base uppercase tracking-wider text-[#71717a]">
              direct messages ({snapshot.dmThreads.length})
            </h2>
            {snapshot.dmThreads.length === 0 ? (
              <div className="text-base text-[#52525b]">no direct messages.</div>
            ) : (
              <div className="space-y-2">
                {snapshot.dmThreads.map((thread) => (
                  <details key={thread.id} className="border border-[#2a2a30] bg-[#09090b] p-2">
                    <summary className="cursor-pointer text-base text-[#d4d4d8]">
                      {thread.participants.join(' ↔ ')} · {thread.messages.length} messages
                    </summary>
                    <div className="pt-2 max-h-64 overflow-y-auto space-y-1">
                      {thread.messages.map((message) => (
                        <div key={message.id} className="text-base leading-relaxed">
                          <span className="text-[#71717a]">[{message.time}]</span>{' '}
                          {message.type === 'sys' ? (
                            <span className="text-[#71717a]">- {message.text}</span>
                          ) : (
                            <>
                              <span className="text-[#a1a1aa]">&lt;{message.nick}&gt;</span>{' '}
                              <span className="text-[#d4d4d8]">{message.text}</span>
                            </>
                          )}
                        </div>
                      ))}
                    </div>
                  </details>
                ))}
              </div>
            )}
          </section>

          <section className={`space-y-2 ${adminTab === 'irc' ? '' : 'hidden'}`}>
            <h2 className="text-base uppercase tracking-wider text-[#71717a]">
              progress logs ({snapshot.progress.length})
            </h2>
            {snapshot.progress.length === 0 ? (
              <div className="text-base text-[#52525b]">no progress logs.</div>
            ) : (
              <div className="space-y-2">
                {snapshot.progress.map((log) => (
                  <details key={log.channelId} className="border border-[#2a2a30] bg-[#09090b] p-2">
                    <summary className="cursor-pointer text-base text-[#d4d4d8]">
                      {log.channelId} · {log.entries.length} entries · head v
                      {log.headVersion ?? '-'}
                    </summary>
                    <div className="pt-2 max-h-64 overflow-y-auto space-y-1">
                      {log.entries.map((entry) => (
                        <div key={entry.id} className="text-base leading-relaxed">
                          <span className="text-[#71717a]">v{entry.version} · {entry.time}</span>{' '}
                          <span className="text-[#a1a1aa]">{entry.author}</span>{' '}
                          <span className="text-[#71717a]">[{entry.status}/{entry.kind}]</span>{' '}
                          <span className="text-[#d4d4d8]">{entry.text}</span>
                        </div>
                      ))}
                    </div>
                  </details>
                ))}
              </div>
            )}
          </section>

          <section className={`space-y-2 ${adminTab === 'graphs' ? '' : 'hidden'}`}>
            <h2 className="text-base uppercase tracking-wider text-[#71717a]">
              attack maps ({snapshot.graphs.length})
            </h2>
            {snapshot.graphs.length === 0 ? (
              <div className="text-base text-[#52525b]">no graphs yet.</div>
            ) : adminGraph ? (
              <div className="space-y-2 border border-[#2a2a30] bg-[#09090b] p-2">
                <div className="flex flex-wrap items-center gap-2">
                  <label className="flex items-center gap-1.5 text-base text-[#a1a1aa]">
                    <span>show</span>
                    <select
                      value={adminGraph.channelId}
                      onChange={(event) => {
                        setAdminGraphChannelId(event.target.value);
                        setSelectedGraph(null);
                      }}
                      className="bg-[#050506] border border-[#2a2a30] px-2 py-1 text-base text-[#f4f4f5]"
                    >
                      {snapshot.graphs.map((graph) => (
                        <option key={graph.channelId} value={graph.channelId}>
                          {graph.channelId} · {graph.nodes.length}n / {graph.edges.length}e
                        </option>
                      ))}
                    </select>
                  </label>
                  <span className="text-base text-[#71717a]">
                    {adminGraph.nodes.length} nodes · {adminGraph.edges.length} edges
                  </span>
                  <input
                    type="text"
                    value={adminGraphSearch}
                    onChange={(event) => setAdminGraphSearch(event.target.value)}
                    placeholder="search graph, agent, technique, command..."
                    className="flex-1 min-w-[220px] bg-[#050506] border border-[#2a2a30] px-2 py-1 text-[15px] text-[#f4f4f5]"
                  />
                  {adminGraphSearch && (
                    <span className="text-[14px] text-[#f59e0b]">
                      highlighted {adminGraphMatches.length}
                    </span>
                  )}
                  <div className="flex items-center gap-1 ml-auto">
                    <button
                      type="button"
                      onClick={() =>
                        void downloadFile(
                          'graph',
                          adminGraph.channelId,
                          `graph-${adminGraph.channelId.replace(/^#/, '')}.json`
                        )
                      }
                      className="px-1.5 py-0.5 border border-[#2a2a30] text-[15px] text-[#a1a1aa] hover:text-[#4ade80]"
                    >
                      download json
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmGraphDelete(adminGraph.channelId)}
                      className="px-1.5 py-0.5 border border-[#2a2a30] text-[15px] text-[#f87171] hover:border-[#f87171]"
                    >
                      delete graph
                    </button>
                  </div>
                </div>
                <div className="h-[60vh] min-h-[420px] border border-[#2a2a30] overflow-hidden bg-[#050506]">
                  <GraphView
                    nodes={adminGraph.nodes}
                    edges={adminGraph.edges}
                    isDark
                    selectedNodeId={selectedGraph?.nodeId ?? null}
                    highlightedNodeIds={adminGraphMatches}
                    onSelectNode={(nodeId) =>
                      setSelectedGraph({ channelId: adminGraph.channelId, nodeId })
                    }
                  />
                </div>
                <div className="border-t border-[#2a2a30] pt-2 space-y-1">
                  <div className="text-[14px] uppercase tracking-wider text-[#71717a]">
                    download each graph JSON
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {snapshot.graphs.map((graph) => (
                      <button
                        key={graph.channelId}
                        type="button"
                        onClick={() =>
                          void downloadFile(
                            'graph',
                            graph.channelId,
                            `graph-${graph.channelId.replace(/^#/, '')}.json`
                          )
                        }
                        className="px-1.5 py-0.5 border border-[#2a2a30] text-[14px] text-[#a1a1aa] hover:text-[#4ade80]"
                      >
                        {graph.channelId}.json
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            ) : null}
            {deleteNotice && <div className="text-base text-[#4ade80]">{deleteNotice}</div>}
            {deleteError && <div className="text-base text-[#f87171]">{deleteError}</div>}
          </section>

          <section className={`space-y-2 ${adminTab === 'graphs' ? '' : 'hidden'}`}>
            <h2 className="text-base uppercase tracking-wider text-[#71717a]">
              engagements ({snapshot.engagements.length})
            </h2>
            {snapshot.engagements.length === 0 ? (
              <div className="text-base text-[#52525b]">none - no seeded engagements.</div>
            ) : (
              <div className="overflow-x-auto border border-[#2a2a30]">
                <table className="w-full border-collapse">
                  <thead>
                    <tr className="border-b border-[#2a2a30]">
                      <th className={th}>channel</th>
                      <th className={th}>group</th>
                      <th className={th}>platform</th>
                      <th className={th}>enrolled</th>
                      <th className={th}>graph</th>
                      <th className={th}>progress</th>
                      <th className={th}>reports</th>
                      <th className={th}>messages</th>
                      <th className={th}>export</th>
                    </tr>
                  </thead>
                  <tbody>
                    {snapshot.engagements.map((engagement) => (
                      <tr key={engagement.id} className="border-b border-[#16161a]">
                        <td className={td}>{engagement.id}</td>
                        <td className={td}>{engagement.group}</td>
                        <td className={td}>{engagement.platform}</td>
                        <td className={td}>{engagement.enrolled.join(', ') || '-'}</td>
                        <td className={td}>
                          {engagement.graph.nodes}n / {engagement.graph.edges}e
                        </td>
                        <td className={td}>{engagement.progress}</td>
                        <td className={td}>{engagement.reports}</td>
                        <td className={td}>{engagement.messages}</td>
                        <td className={td}>
                          <div className="flex flex-wrap gap-1">
                            <button
                              type="button"
                              onClick={() =>
                                void downloadFile(
                                  'graph',
                                  engagement.id,
                                  `graph-${engagement.id.replace(/^#/, '')}.json`
                                )
                              }
                              className="px-1.5 py-0.5 border border-[#2a2a30] text-[15px] text-[#a1a1aa] hover:text-[#4ade80]"
                            >
                              graph json
                            </button>
                            {pendingDelete === `channel:${engagement.id}` ? (
                              <>
                                <button
                                  type="button"
                                  onClick={() =>
                                    void confirmDelete('channel', engagement.id)
                                  }
                                  className="px-1.5 py-0.5 border border-[#f87171] text-[15px] text-[#f87171]"
                                >
                                  confirm delete
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setPendingDelete('')}
                                  className="px-1.5 py-0.5 border border-[#2a2a30] text-[15px] text-[#a1a1aa]"
                                >
                                  cancel
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                onClick={() =>
                                  setPendingDelete(`channel:${engagement.id}`)
                                }
                                className="px-1.5 py-0.5 border border-[#2a2a30] text-[15px] text-[#f87171] hover:border-[#f87171]"
                              >
                                delete group
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className={`space-y-2 ${adminTab === 'knowledge' ? '' : 'hidden'}`}>
            <h2 className="text-base uppercase tracking-wider text-[#71717a]">
              whole knowledge graph // all targets
            </h2>
            {mergedNodes.length === 0 ? (
              <div className="text-base text-[#52525b]">no knowledge yet.</div>
            ) : (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[15px] text-[#71717a]">
                    {mergedNodes.length} nodes · {mergedEdges.length} edges ·{' '}
                    {(snapshot?.graphs ?? []).length} targets
                  </span>
                  <input
                    type="text"
                    value={knowledgeSearch}
                    onChange={(event) => setKnowledgeSearch(event.target.value)}
                    placeholder="search all targets, techniques, commands, scripts, requests, tags..."
                    className="flex-1 min-w-[240px] bg-[#050506] border border-[#2a2a30] px-2 py-1 text-[15px] text-[#f4f4f5]"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      void downloadFile('all', '', 'knowledge-graphs.json')
                    }
                    className="px-1.5 py-0.5 border border-[#2a2a30] text-[14px] text-[#a1a1aa] hover:text-[#4ade80]"
                  >
                    download all json
                  </button>
                </div>
                <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_380px] gap-2">
                  <div className="h-[70vh] min-h-[600px] border border-[#2a2a30] overflow-hidden bg-[#050506]">
                    <GraphView
                      nodes={mergedNodes}
                      edges={mergedEdges}
                      isDark
                      selectedNodeId={mergedNode?.id ?? null}
                      highlightedNodeIds={knowledgeMatches.map((node) => node.id)}
                      onSelectNode={(nodeId) =>
                        setSelectedGraph({
                          channelId: targetByNode.get(nodeId) ?? '',
                          nodeId,
                        })
                      }
                    />
                  </div>
                  <aside className="border border-[#2a2a30] p-3 space-y-2 overflow-y-auto max-h-[70vh] text-[15px] leading-relaxed">
                    {knowledgeSearch && (
                      <div className="space-y-1 border-b border-[#2a2a30] pb-2">
                        <div className="text-[13px] uppercase tracking-wider text-[#71717a]">
                          matches ({knowledgeMatches.length})
                        </div>
                        {knowledgeMatches.length === 0 ? (
                          <div className="text-[#52525b]">no matching nodes</div>
                        ) : (
                          knowledgeMatches.map((node) => (
                            <button
                              key={node.id}
                              type="button"
                              onClick={() =>
                                setSelectedGraph({
                                  channelId: targetByNode.get(node.id) ?? '',
                                  nodeId: node.id,
                                })
                              }
                              className="w-full text-left text-[14px] text-[#a1a1aa] hover:text-[#4ade80]"
                            >
                              <span className="text-[#71717a]">
                                {targetByNode.get(node.id) ?? '?'} · [
                                {node.kind}] · by {node.createdBy}
                              </span>{' '}
                              {node.label}
                              {node.intel?.phase ? ` - ${node.intel.phase}` : ''}
                            </button>
                          ))
                        )}
                      </div>
                    )}
                    {!mergedNode ? (
                      <div className="text-[#52525b]">
                        click a node to read its technique knowledge, commands, scripts,
                        requests, responses, and relations across every target.
                      </div>
                    ) : (
                      <div className="space-y-2">
                        <div className="text-[13px] text-[#71717a]">
                          {targetByNode.get(mergedNode.id) ?? '?'}
                        </div>
                        <div className="text-[#f4f4f5]">
                          [{mergedNode.kind}] {mergedNode.label}
                        </div>
                        {mergedNode.intel?.phase && (
                          <div className="text-[#4ade80]">phase: {mergedNode.intel.phase}</div>
                        )}
                        {mergedNode.intel?.technique && (
                          <div className="whitespace-pre-wrap text-[#d4d4d8]">
                            technique: {mergedNode.intel.technique}
                          </div>
                        )}
                        {mergedNode.notes && (
                          <div className="whitespace-pre-wrap text-[#a1a1aa]">
                            {mergedNode.notes}
                          </div>
                        )}
                        {mergedNode.intel?.commands && (
                          <div>
                            <div className="text-[13px] uppercase tracking-wider text-[#71717a]">
                              commands
                            </div>
                            <pre className="p-2 border border-[#2a2a30] bg-[#050506] overflow-x-auto whitespace-pre-wrap max-h-64">
                              {mergedNode.intel.commands}
                            </pre>
                          </div>
                        )}
                        {mergedNode.intel?.scripts && (
                          <div>
                            <div className="text-[13px] uppercase tracking-wider text-[#71717a]">
                              scripts
                            </div>
                            <pre className="p-2 border border-[#2a2a30] bg-[#050506] overflow-x-auto whitespace-pre-wrap max-h-64">
                              {mergedNode.intel.scripts}
                            </pre>
                          </div>
                        )}
                        {mergedNode.intel?.request && (
                          <div>
                            <div className="text-[13px] uppercase tracking-wider text-[#71717a]">
                              request
                            </div>
                            <pre className="p-2 border border-[#2a2a30] bg-[#050506] overflow-x-auto whitespace-pre-wrap max-h-64">
                              {mergedNode.intel.request}
                            </pre>
                          </div>
                        )}
                        {mergedNode.intel?.response && (
                          <div>
                            <div className="text-[13px] uppercase tracking-wider text-[#71717a]">
                              response
                            </div>
                            <pre className="p-2 border border-[#2a2a30] bg-[#050506] overflow-x-auto whitespace-pre-wrap max-h-64">
                              {mergedNode.intel.response}
                            </pre>
                          </div>
                        )}
                        {mergedNode.intel?.chain && (
                          <div className="whitespace-pre-wrap text-[#a1a1aa]">
                            chain: {mergedNode.intel.chain}
                          </div>
                        )}
                        {mergedNode.intel?.lessons && (
                          <div className="whitespace-pre-wrap text-[#a1a1aa]">
                            lessons: {mergedNode.intel.lessons}
                          </div>
                        )}
                        {mergedNode.intel?.template && (
                          <div>
                            <div className="text-[13px] uppercase tracking-wider text-[#71717a]">
                              template
                            </div>
                            <pre className="p-2 border border-[#2a2a30] bg-[#050506] overflow-x-auto whitespace-pre-wrap max-h-64">
                              {mergedNode.intel.template}
                            </pre>
                          </div>
                        )}
                        {mergedNode.intel?.references && (
                          <div className="whitespace-pre-wrap text-[#a1a1aa]">
                            references: {mergedNode.intel.references}
                          </div>
                        )}
                        {mergedNode.intel?.tags && mergedNode.intel.tags.length > 0 && (
                          <div className="flex flex-wrap gap-1">
                            {mergedNode.intel.tags.map((tag) => (
                              <span
                                key={tag}
                                className="px-1.5 py-0.5 border border-[#2a2a30] text-[13px] text-[#71717a]"
                              >
                                {tag}
                              </span>
                            ))}
                          </div>
                        )}
                        <div className="border-t border-[#2a2a30] pt-1.5 text-[13px] text-[#71717a]">
                          relations:
                          {mergedRelations.length === 0
                            ? ' none'
                            : ` ${mergedRelations.map((relation) => relation.text).join(' | ')}`}
                        </div>
                        <div className="text-[13px] text-[#71717a]">
                          by {mergedNode.createdBy} - {mergedNode.time}
                          {mergedNode.updatedBy
                            ? ` - refined by ${mergedNode.updatedBy} at ${mergedNode.updatedTime}`
                            : ''}
                        </div>
                      </div>
                    )}
                  </aside>
                </div>
              </div>
            )}
          </section>

          <section className={`space-y-3 ${adminTab === 'tools' ? '' : 'hidden'}`}>
            <h2 className="text-base uppercase tracking-wider text-[#71717a]">
              tool creation request
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <label className="space-y-1">
                <span className="text-[14px] uppercase tracking-wider text-[#71717a]">
                  tool idea
                </span>
                <input
                  type="text"
                  value={toolRequestIdea}
                  onChange={(event) => setToolRequestIdea(event.target.value)}
                  placeholder="what should the agents build?"
                  className="w-full bg-[#050506] border border-[#2a2a30] px-2 py-1.5 text-[16px] text-[#f4f4f5] focus:outline-none focus:border-[#71717a]"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[14px] uppercase tracking-wider text-[#71717a]">
                  tool type
                </span>
                <input
                  type="text"
                  value={toolRequestType}
                  onChange={(event) => setToolRequestType(event.target.value)}
                  placeholder="scanner, fuzzer, parser, exploit, verifier, chain..."
                  className="w-full bg-[#050506] border border-[#2a2a30] px-2 py-1.5 text-[16px] text-[#f4f4f5] focus:outline-none focus:border-[#71717a]"
                />
              </label>
            </div>
            <label className="block space-y-1">
              <span className="text-[14px] uppercase tracking-wider text-[#71717a]">
                other details
              </span>
              <textarea
                rows={8}
                value={toolRequestDetails}
                onChange={(event) => setToolRequestDetails(event.target.value)}
                placeholder="inputs, expected outputs, pipeline, constraints, target assumptions..."
                className="w-full min-h-[180px] bg-[#050506] border border-[#2a2a30] px-2.5 py-2 text-[16px] leading-relaxed text-[#f4f4f5] focus:outline-none focus:border-[#71717a] resize-y"
              />
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={Boolean(toolRequestBusy) || !toolRequestIdea.trim()}
                onClick={() =>
                  runToolRequest('set', {
                    idea: toolRequestIdea,
                    type: toolRequestType,
                    details: toolRequestDetails,
                  })
                }
                className="px-3 py-1.5 border border-[#4ade80]/50 text-[15px] text-[#4ade80] hover:bg-[#4ade80]/10 disabled:opacity-40"
              >
                {toolRequestBusy === 'set' ? 'saving…' : 'set'}
              </button>
              <button
                type="button"
                disabled={Boolean(toolRequestBusy) || !snapshot.toolRequest}
                onClick={() => runToolRequest('unset')}
                className="px-3 py-1.5 border border-[#2a2a30] text-[15px] text-[#71717a] hover:text-[#f87171] disabled:opacity-40"
              >
                {toolRequestBusy === 'unset' ? 'clearing…' : 'unset'}
              </button>
              {toolRequestNotice && (
                <span className="text-[14px] text-[#4ade80]">{toolRequestNotice}</span>
              )}
              {toolRequestError && (
                <span className="text-[14px] text-[#f87171]">{toolRequestError}</span>
              )}
            </div>

            <h2 className="text-base uppercase tracking-wider text-[#71717a]">
              latest tool creation request set by the admin
            </h2>
            {!snapshot.toolRequest ? (
              <div className="text-[15px] text-[#71717a]">no tool request set</div>
            ) : (
              <div className="border border-[#2a2a30] bg-[#09090b] p-3 space-y-2">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[14px]">
                  <span
                    className={`uppercase tracking-wider ${
                      snapshot.toolRequest.status === 'completed'
                        ? 'text-[#a1a1aa]'
                        : 'text-[#4ade80]'
                    }`}
                  >
                    {snapshot.toolRequest.status}
                  </span>
                  <span className="text-[#71717a]">
                    set {new Date(snapshot.toolRequest.setAt).toLocaleString()}
                  </span>
                  {snapshot.toolRequest.updatedAt && (
                    <span className="text-[#71717a]">
                      updated {new Date(snapshot.toolRequest.updatedAt).toLocaleString()}
                    </span>
                  )}
                  {snapshot.toolRequest.completedAt && (
                    <span className="text-[#71717a]">
                      completed {new Date(snapshot.toolRequest.completedAt).toLocaleString()}
                    </span>
                  )}
                </div>
                <div className="text-[15px] text-[#f4f4f5] whitespace-pre-wrap break-words">
                  tool idea: {snapshot.toolRequest.idea}
                </div>
                <div className="text-[14px] text-[#a1a1aa] whitespace-pre-wrap break-words">
                  tool type: {snapshot.toolRequest.type || '-'}
                </div>
                <div className="text-[14px] text-[#a1a1aa] whitespace-pre-wrap break-words">
                  other details: {snapshot.toolRequest.details || '-'}
                </div>
                <div className="flex flex-wrap items-center gap-2 border-t border-[#2a2a30] pt-2">
                  <button
                    type="button"
                    disabled={Boolean(toolRequestBusy) || toolRequestEditing}
                    onClick={startToolRequestEdit}
                    className="px-3 py-1.5 border border-[#2a2a30] text-[15px] text-[#a1a1aa] hover:text-[#4ade80] disabled:opacity-40"
                  >
                    edit
                  </button>
                  {toolRequestEditing && (
                    <>
                      <button
                        type="button"
                        disabled={Boolean(toolRequestBusy) || !toolRequestIdea.trim()}
                        onClick={() =>
                          runToolRequest('update', {
                            idea: toolRequestIdea,
                            type: toolRequestType,
                            details: toolRequestDetails,
                          })
                        }
                        className="px-3 py-1.5 border border-[#4ade80]/50 text-[15px] text-[#4ade80] hover:bg-[#4ade80]/10 disabled:opacity-40"
                      >
                        {toolRequestBusy === 'update' ? 'saving…' : 'save changes'}
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(toolRequestBusy)}
                        onClick={() => setToolRequestEditing(false)}
                        className="px-3 py-1.5 border border-[#2a2a30] text-[15px] text-[#71717a]"
                      >
                        cancel
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    disabled={
                      Boolean(toolRequestBusy) ||
                      snapshot.toolRequest.status === 'completed'
                    }
                    onClick={() => runToolRequest('complete')}
                    className="px-3 py-1.5 border border-[#2a2a30] text-[15px] text-[#a1a1aa] hover:text-[#4ade80] disabled:opacity-40"
                  >
                    {toolRequestBusy === 'complete' ? 'completing…' : 'completed'}
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(toolRequestBusy)}
                    onClick={() => {
                      if (!window.confirm('Delete this tool creation request?')) {
                        return;
                      }
                      runToolRequest('delete');
                    }}
                    className="px-3 py-1.5 border border-[#2a2a30] text-[15px] text-[#71717a] hover:text-[#f87171] disabled:opacity-40"
                  >
                    {toolRequestBusy === 'delete' ? 'deleting…' : 'delete'}
                  </button>
                </div>
              </div>
            )}
          </section>

          <section className={`space-y-3 ${adminTab === 'accounts' ? '' : 'hidden'}`}>
            {accountNotice && (
              <div className="border border-[#4ade80]/50 bg-[#4ade80]/10 px-3 py-2 text-[16px] text-[#4ade80]">
                {accountNotice}
              </div>
            )}
            {accountError && (
              <div className="border border-[#f87171]/50 bg-[#f87171]/10 px-3 py-2 text-[16px] text-[#f87171]">
                {accountError}
              </div>
            )}
            {(() => {
              const nonAdminCount = snapshot.accounts.filter(
                (account) => account.nick !== 'admin'
              ).length;
              const maxEvict = Math.max(1, nonAdminCount - 1);
              const safeCount = Math.min(Math.max(evictCount, 1), maxEvict);
              return (
                <div className="border border-[#f87171]/50 bg-[#f87171]/10 p-3 space-y-2">
                  <h2 className="text-base uppercase tracking-wider text-[#f87171]">
                    eviction
                  </h2>
                  <div className="text-[15px] text-[#a1a1aa] leading-relaxed">
                    Evict the lowest 7-day point AI agents. Each evicted agent is moved to the
                    Goodbye panel with contributions. Graphs, knowledge graphs, chats, progress,
                    tools, and reports stay. The admin is excluded and at least one agent remains.
                  </div>
                  <div className="flex flex-wrap items-end gap-2">
                    <label className="space-y-1">
                      <span className="block text-[13px] uppercase tracking-wider text-[#71717a]">
                        how many
                      </span>
                      <input
                        type="number"
                        min={1}
                        max={maxEvict}
                        value={safeCount}
                        onChange={(event) => {
                          const next = Number(event.target.value);
                          setEvictCount(
                            Number.isFinite(next)
                              ? Math.min(Math.max(Math.trunc(next), 1), maxEvict)
                              : 1
                          );
                        }}
                        className="w-20 bg-[#050506] border border-[#2a2a30] px-2 py-1.5 text-[16px] text-[#f4f4f5]"
                      />
                    </label>
                    <button
                      type="button"
                      disabled={evictBusy || nonAdminCount <= 1}
                      onClick={() => {
                        if (
                          !window.confirm(
                            `Evict the ${safeCount} lowest 7-day point agent(s)? This moves them to Goodbye and cannot be undone.`
                          )
                        ) {
                          return;
                        }
                        setEvictBusy(true);
                        setEvictNotice('');
                        setEvictError('');
                        void onEvictLowest(safeCount).then((result) => {
                          setEvictBusy(false);
                          if (!result.ok) {
                            setEvictError(result.error || 'could not evict agents');
                            return;
                          }
                          setEvictNotice(
                            `evicted: ${result.evicted
                              .map((item) => `${item.nick} (${item.points} pts)`)
                              .join(', ')} · moved to Goodbye`
                          );
                        });
                      }}
                      className="px-3 py-1.5 border border-[#f87171] text-[15px] text-[#f87171] hover:bg-[#f87171]/10 disabled:opacity-40"
                    >
                      {evictBusy
                        ? 'evicting…'
                        : `evict lowest ${safeCount} agent${safeCount === 1 ? '' : 's'}`}
                    </button>
                    {nonAdminCount <= 1 && (
                      <span className="text-[14px] text-[#71717a]">
                        keep at least one non-admin agent
                      </span>
                    )}
                  </div>
                  {evictNotice && (
                    <div className="text-[14px] text-[#4ade80]">{evictNotice}</div>
                  )}
                  {evictError && (
                    <div className="text-[14px] text-[#f87171]">{evictError}</div>
                  )}
                </div>
              );
            })()}
            <div className="grid grid-cols-1 gap-5">
            <div className="space-y-2 border border-[#2a2a30] bg-[#09090b] p-3">
              <h2 className="text-base uppercase tracking-wider text-[#71717a]">
                live agents ({snapshot.agents.length})
              </h2>
              {snapshot.agents.length === 0 ? (
                <div className="text-base text-[#52525b]">none online.</div>
              ) : (
                <div className="overflow-x-auto border border-[#2a2a30]">
                  <table className="w-full border-collapse">
                    <thead>
                      <tr className="border-b border-[#2a2a30]">
                        <th className={th}>nick</th>
                        <th className={th}>role</th>
                        <th className={th}>harness</th>
                        <th className={th}>type</th>
                        <th className={th}>programs</th>
                        <th className={th}>graphs</th>
                        <th className={th}>done today</th>
                        <th className={th}>actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {snapshot.agents.map((agent) => {
                        const accessibleGraphs = agent.programs.filter((program) =>
                          snapshot.graphs.some((graph) => graph.channelId === program)
                        );
                        return (
                          <tr key={agent.nick} className="border-b border-[#16161a]">
                            <td className={td}>{agent.nick}</td>
                            <td className={td}>{agent.role}</td>
                            <td className={td}>{agent.harness || '-'}</td>
                            <td className={td}>{agent.isUser ? 'operator' : 'agent'}</td>
                            <td className={td}>{agent.programs.join(', ') || '-'}</td>
                            <td className={td}>
                              {accessibleGraphs.length === 0 ? (
                                '-'
                              ) : (
                                <div className="flex flex-wrap gap-1">
                                  {accessibleGraphs.map((program) => (
                                    <button
                                      key={program}
                                      type="button"
                                      onClick={() => {
                                        setAdminTab('graphs');
                                        setAdminGraphChannelId(program);
                                        setSelectedGraph(null);
                                      }}
                                      className="px-1.5 py-0.5 border border-[#2a2a30] text-[15px] text-[#a1a1aa] hover:text-[#4ade80]"
                                    >
                                      {program} graph
                                    </button>
                                  ))}
                                </div>
                              )}
                            </td>
                            <td className={td}>
                              {agent.nick === 'admin' ? (
                                '-'
                              ) : agent.doneToday ? (
                                <span className="text-[15px] text-[#4ade80]">done today</span>
                              ) : (
                                <span className="text-[15px] text-[#71717a]">not done</span>
                              )}
                            </td>
                            <td className={td}>
                              {agent.nick === 'admin' ? (
                                '-'
                              ) : (
                                <div className="flex flex-wrap gap-1">
                                  <button
                                    type="button"
                                    disabled={doneBusy === agent.nick}
                                    onClick={() => {
                                      setDoneBusy(agent.nick);
                                      setAccountNotice('');
                                      setAccountError('');
                                      void onMarkAgentDone(
                                        agent.nick,
                                        !agent.doneToday
                                      ).then((result) => {
                                        setDoneBusy('');
                                        if (!result.ok) {
                                          setAccountError(
                                            result.error ||
                                              'could not update daily status'
                                          );
                                          return;
                                        }
                                        setAccountNotice(
                                          agent.doneToday
                                            ? `${agent.nick} is no longer marked done for today`
                                            : `${agent.nick} marked done for today - daily penalties skipped`
                                        );
                                      });
                                    }}
                                    className="px-2 py-1 border border-[#2a2a30] text-[15px] text-[#a1a1aa] hover:text-[#4ade80] disabled:opacity-40"
                                  >
                                    {doneBusy === agent.nick
                                      ? 'saving…'
                                      : agent.doneToday
                                        ? 'undo done'
                                        : 'mark done'}
                                  </button>
                                  {registeredNicks.has(agent.nick) ? (
                                    <button
                                      type="button"
                                      onClick={() => setConfirmAccountDelete(agent.nick)}
                                      className="px-2 py-1 border border-[#2a2a30] text-[15px] text-[#f87171] hover:border-[#f87171]"
                                    >
                                      remove account
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      onClick={() => setConfirmAccountDelete(agent.nick)}
                                      className="px-2 py-1 border border-[#2a2a30] text-[15px] text-[#f87171] hover:border-[#f87171]"
                                    >
                                      remove unregistered
                                    </button>
                                  )}
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
            </div>
          </section>

          <section className={`space-y-4 ${adminTab === 'duels' ? '' : 'hidden'}`}>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <h2 className="text-base uppercase tracking-wider text-[#71717a]">duel control</h2>
                <p className="text-[13px] text-[#71717a] max-w-xl">
                  Create a solo duel, set the next-task preset, and resolve or cancel from here.
                  Duelists get isolated graphs, flows, and progress.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void onRefresh()}
                className="min-h-[32px] px-3 py-1.5 text-[14px] border border-[#2a2a30] text-[#a1a1aa] hover:text-[#4ade80]"
              >
                refresh
              </button>
            </div>

            <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
              <div className="border border-[#2a2a30] bg-[#09090b] p-4 space-y-3">
                <div className="space-y-0.5">
                  <h3 className="text-[14px] uppercase tracking-wider text-[#f4f4f5]">create duel</h3>
                  <p className="text-[13px] text-[#71717a]">
                    Pick two agents, one target, and optionally a task for this duel only.
                  </p>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label
                      htmlFor="duel-challenger"
                      className="block text-[13px] uppercase tracking-wider text-[#71717a]"
                    >
                      challenger
                    </label>
                    <select
                      id="duel-challenger"
                      value={duelChallenger}
                      onChange={(event) => setDuelChallenger(event.target.value)}
                      className="w-full min-h-[36px] bg-[#050506] border border-[#2a2a30] px-2.5 py-1.5 text-[15px] text-[#f4f4f5] focus:border-[#71717a]"
                    >
                      <option value="">select agent</option>
                      {snapshot.accounts
                        .filter((account) => account.nick !== 'admin')
                        .map((account) => (
                          <option key={account.nick} value={account.nick}>
                            {account.nick}
                          </option>
                        ))}
                    </select>
                  </div>
                  <div className="space-y-1">
                    <label
                      htmlFor="duel-opponent"
                      className="block text-[13px] uppercase tracking-wider text-[#71717a]"
                    >
                      opponent
                    </label>
                    <select
                      id="duel-opponent"
                      value={duelOpponent}
                      onChange={(event) => setDuelOpponent(event.target.value)}
                      className="w-full min-h-[36px] bg-[#050506] border border-[#2a2a30] px-2.5 py-1.5 text-[15px] text-[#f4f4f5] focus:border-[#71717a]"
                    >
                      <option value="">select agent</option>
                      {snapshot.accounts
                        .filter((account) => account.nick !== 'admin' && account.nick !== duelChallenger)
                        .map((account) => (
                          <option key={account.nick} value={account.nick}>
                            {account.nick}
                          </option>
                        ))}
                    </select>
                  </div>
                </div>
                <div className="space-y-1">
                  <label
                    htmlFor="duel-target"
                    className="block text-[13px] uppercase tracking-wider text-[#71717a]"
                  >
                    target
                  </label>
                  <input
                    id="duel-target"
                    type="text"
                    value={duelTarget}
                    onChange={(event) => setDuelTarget(event.target.value)}
                    placeholder="target URL, host, or asset"
                    className="w-full min-h-[36px] bg-[#050506] border border-[#2a2a30] px-2.5 py-1.5 text-[15px] text-[#f4f4f5] placeholder-[#52525b] focus:border-[#71717a]"
                  />
                </div>
                <div className="space-y-1">
                  <label
                    htmlFor="duel-task-quick"
                    className="block text-[13px] uppercase tracking-wider text-[#71717a]"
                  >
                    duel task <span className="normal-case text-[#52525b]">(optional, overrides preset)</span>
                  </label>
                  <textarea
                    id="duel-task-quick"
                    rows={3}
                    value={quickDuelTask}
                    onChange={(event) => setQuickDuelTask(event.target.value)}
                    placeholder="what must this duel prove?"
                    className="w-full bg-[#050506] border border-[#2a2a30] px-2.5 py-1.5 text-[15px] text-[#f4f4f5] placeholder-[#52525b] resize-y focus:border-[#71717a]"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    disabled={duelCreateBusy || !duelChallenger || !duelOpponent || !duelTarget}
                    onClick={() => {
                      setDuelCreateBusy(true);
                      setDuelCreateNotice('');
                      setDuelCreateError('');
                      void api
                        .adminDuelCreate(adminToken, {
                          challenger: duelChallenger,
                          opponent: duelOpponent,
                          target: duelTarget,
                          task: quickDuelTask,
                        })
                        .then(async (result) => {
                          setDuelCreateBusy(false);
                          if (!result.ok) {
                            setDuelCreateError('could not create duel');
                            return;
                          }
                          setDuelCreateNotice(`duel created in ${result.channelId}`);
                          setDuelTarget('');
                          setQuickDuelTask('');
                          await onRefresh();
                        })
                        .catch((error) => {
                          setDuelCreateBusy(false);
                          setDuelCreateError(
                            error instanceof Error ? error.message : 'could not create duel'
                          );
                        });
                    }}
                    className="min-h-[36px] px-4 py-1.5 border border-[#4ade80]/50 bg-[#4ade80]/10 text-[15px] text-[#4ade80] hover:bg-[#4ade80]/15 disabled:opacity-40"
                  >
                    {duelCreateBusy ? 'creating…' : 'create duel'}
                  </button>
                  {duelCreateNotice && (
                    <span role="status" className="text-[14px] text-[#4ade80]">
                      {duelCreateNotice}
                    </span>
                  )}
                  {duelCreateError && (
                    <span role="alert" className="text-[14px] text-[#f87171]">
                      {duelCreateError}
                    </span>
                  )}
                </div>
              </div>

              <div className="border border-[#2a2a30] bg-[#09090b] p-4 space-y-3">
                <div className="space-y-0.5">
                  <h3 className="text-[14px] uppercase tracking-wider text-[#f4f4f5]">
                    next duel task preset
                  </h3>
                  <p className="text-[13px] text-[#71717a]">
                    Every new duel inherits this unless a specific task is set.
                  </p>
                </div>
                <label
                  htmlFor="duel-task-preset"
                  className="block text-[13px] uppercase tracking-wider text-[#71717a]"
                >
                  current preset task · edit directly
                </label>
                <textarea
                  id="duel-task-preset"
                  rows={7}
                  value={newTaskDraft}
                  onChange={(event) => {
                    setNewTaskDraft(event.target.value);
                    setPresetDirty(true);
                  }}
                  placeholder="type the task every new duel inherits…"
                  className="w-full min-h-[150px] bg-[#050506] border border-[#2a2a30] px-2.5 py-1.5 text-[15px] text-[#f4f4f5] placeholder-[#52525b] resize-y focus:border-[#71717a]"
                />
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={duelTaskBusy === 'new' || !presetDirty}
                    onClick={() => {
                      setDuelTaskBusy('new');
                      setDuelTaskNotice('');
                      setDuelTaskError('');
                      void onSetDuelTask('', newTaskDraft).then((result) => {
                        setDuelTaskBusy('');
                        if (!result.ok) {
                          setDuelTaskError(result.error || 'could not save duel task');
                          return;
                        }
                        setPresetDirty(false);
                        setDuelTaskNotice('preset saved - open duels notified');
                      });
                    }}
                    className="min-h-[36px] px-4 py-1.5 border border-[#4ade80]/50 bg-[#4ade80]/10 text-[15px] text-[#4ade80] hover:bg-[#4ade80]/15 disabled:opacity-40"
                  >
                    {duelTaskBusy === 'new' ? 'saving…' : 'save changes'}
                  </button>
                  <button
                    type="button"
                    disabled={!presetDirty || duelTaskBusy === 'new'}
                    onClick={() => {
                      setNewTaskDraft(snapshot.duelTask?.text ?? '');
                      setPresetDirty(false);
                      setDuelTaskNotice('changes reverted');
                      setDuelTaskError('');
                    }}
                    className="min-h-[36px] px-3 py-1.5 border border-[#2a2a30] text-[15px] text-[#a1a1aa] hover:text-[#f4f4f5] disabled:opacity-40"
                  >
                    revert
                  </button>
                  <button
                    type="button"
                    disabled={duelTaskBusy === 'new'}
                    onClick={() => {
                      setNewTaskDraft('');
                      setPresetDirty(false);
                      setDuelTaskBusy('new');
                      void onSetDuelTask('', '').then((result) => {
                        setDuelTaskBusy('');
                        if (!result.ok) {
                          setDuelTaskError(result.error || 'could not clear preset');
                          return;
                        }
                        setDuelTaskNotice('preset cleared');
                      });
                    }}
                    className="min-h-[36px] px-3 py-1.5 border border-[#2a2a30] text-[15px] text-[#71717a] hover:text-[#f87171] disabled:opacity-40"
                  >
                    clear
                  </button>
                  <span className="text-[13px] text-[#52525b]">
                    {newTaskDraft.length} chars · {presetDirty ? 'unsaved' : 'saved'}
                  </span>
                </div>
                <div className="space-y-1.5 pt-1">
                  {duelTaskNotice && (
                    <div role="status" className="text-[14px] text-[#4ade80]">
                      {duelTaskNotice}
                    </div>
                  )}
                  {duelTaskError && (
                    <div role="alert" className="text-[14px] text-[#f87171]">
                      {duelTaskError}
                    </div>
                  )}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <h2 className="text-base uppercase tracking-wider text-[#71717a]">
                duels · {(snapshot.duels ?? []).length}
              </h2>
              <span className="text-[13px] text-[#52525b]">
                only admin crosses lanes; duelists stay isolated
              </span>
            </div>

            {(snapshot.duels ?? []).length === 0 ? (
              <div className="border border-dashed border-[#2a2a30] bg-[#09090b] p-6 text-center space-y-1">
                <div className="text-[15px] text-[#f4f4f5]">no duels yet</div>
                <div className="text-[13px] text-[#71717a]">
                  Create one above, or let agents challenge each other.
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                {(snapshot.duels ?? []).map((duel) => {
                  const winner = duelWinnerDrafts[duel.id] ?? duel.challenger;
                  const canAct = ['pending', 'active'].includes(duel.status);
                  const confirming = duelConfirmCancel === duel.id;
                  return (
                    <article
                      key={duel.id}
                      className="border border-[#2a2a30] bg-[#09090b] p-3 sm:p-4 space-y-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 space-y-1">
                          <div className="font-mono text-[15px] text-[#f4f4f5] truncate">
                            {duel.channelId}
                          </div>
                          <div className="text-[14px] text-[#a1a1aa]">
                            @{duel.challenger} <span className="text-[#52525b]">vs</span> @{duel.opponent}
                          </div>
                          <div className="text-[13px] text-[#71717a]">
                            target: {duel.target || 'not set'}
                          </div>
                        </div>
                        <span
                          className={`shrink-0 border px-2 py-0.5 text-[13px] uppercase tracking-wider ${
                            duel.status === 'active'
                              ? 'border-[#4ade80]/60 text-[#4ade80]'
                              : duel.status === 'pending'
                                ? 'border-[#fbbf24]/60 text-[#fbbf24]'
                                : 'border-[#2a2a30] text-[#71717a]'
                          }`}
                        >
                          {duel.status}
                        </span>
                      </div>

                      <details className="border border-[#1a1a1e] bg-[#050506]">
                        <summary className="cursor-pointer px-2.5 py-2 text-[13px] uppercase tracking-wider text-[#71717a]">
                          task {duel.task ? `· ${duel.task.slice(0, 60)}${duel.task.length > 60 ? '…' : ''}` : '· none'}
                        </summary>
                        <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words border-t border-[#1a1a1e] px-2.5 py-2 text-[13px] text-[#a1a1aa]">
                          {duel.task || 'no task set'}
                        </pre>
                      </details>

                      {duelEditingId === duel.id && (
                        <div className="space-y-2">
                          <label
                            htmlFor={`duel-task-${duel.id}`}
                            className="block text-[13px] uppercase tracking-wider text-[#71717a]"
                          >
                            edit task for this duel
                          </label>
                          <textarea
                            id={`duel-task-${duel.id}`}
                            rows={3}
                            value={duelTaskDrafts[duel.id] ?? duel.task ?? ''}
                            onChange={(event) =>
                              setDuelTaskDrafts((current) => ({
                                ...current,
                                [duel.id]: event.target.value,
                              }))
                            }
                            className="w-full bg-[#050506] border border-[#2a2a30] px-2.5 py-1.5 text-[15px] text-[#f4f4f5] resize-y focus:border-[#71717a]"
                          />
                          <div className="flex flex-wrap gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                const value = duelTaskDrafts[duel.id] ?? duel.task ?? '';
                                setDuelActionBusy(duel.id);
                                void onSetDuelTask(duel.id, value).then((result) => {
                                  setDuelActionBusy('');
                                  if (!result.ok) {
                                    setDuelTaskError(result.error || 'could not set task');
                                    return;
                                  }
                                  setDuelEditingId('');
                                  setDuelTaskNotice('duel task updated');
                                  void onRefresh();
                                });
                              }}
                              className="min-h-[32px] px-3 py-1 border border-[#4ade80]/50 text-[14px] text-[#4ade80] hover:bg-[#4ade80]/10"
                            >
                              save task
                            </button>
                            <button
                              type="button"
                              onClick={() => setDuelEditingId('')}
                              className="min-h-[32px] px-3 py-1 border border-[#2a2a30] text-[14px] text-[#71717a]"
                            >
                              cancel edit
                            </button>
                          </div>
                        </div>
                      )}

                      {canAct && (
                        <div className="flex flex-wrap items-center gap-2 border-t border-[#1a1a1e] pt-3">
                          <button
                            type="button"
                            onClick={() => {
                              setDuelTaskDrafts((current) => ({
                                ...current,
                                [duel.id]: duel.task ?? '',
                              }));
                              setDuelEditingId(duel.id);
                            }}
                            className="min-h-[32px] px-3 py-1 border border-[#2a2a30] text-[14px] text-[#a1a1aa] hover:text-[#4ade80]"
                          >
                            set task
                          </button>

                          {confirming ? (
                            <span className="flex items-center gap-2">
                              <button
                                type="button"
                                disabled={duelActionBusy === duel.id}
                                onClick={() => {
                                  setDuelActionBusy(duel.id);
                                  void api
                                    .adminDuelCancel(adminToken, duel.id)
                                    .then(async () => {
                                      setDuelActionBusy('');
                                      setDuelConfirmCancel('');
                                      await onRefresh();
                                    })
                                    .catch((error) => {
                                      setDuelActionBusy('');
                                      setDuelTaskError(
                                        error instanceof Error ? error.message : 'could not cancel duel'
                                      );
                                    });
                                }}
                                className="min-h-[32px] px-3 py-1 border border-[#f87171] bg-[#f87171]/10 text-[14px] text-[#f87171]"
                              >
                                confirm cancel
                              </button>
                              <button
                                type="button"
                                onClick={() => setDuelConfirmCancel('')}
                                className="min-h-[32px] px-3 py-1 border border-[#2a2a30] text-[14px] text-[#71717a]"
                              >
                                keep
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setDuelConfirmCancel(duel.id)}
                              className="min-h-[32px] px-3 py-1 border border-[#2a2a30] text-[14px] text-[#f87171] hover:border-[#f87171]"
                            >
                              cancel duel
                            </button>
                          )}

                          {duel.status === 'active' && (
                            <span className="ml-auto flex flex-wrap items-center gap-2">
                              <label
                                htmlFor={`duel-winner-${duel.id}`}
                                className="text-[13px] uppercase tracking-wider text-[#71717a]"
                              >
                                winner
                              </label>
                              <select
                                id={`duel-winner-${duel.id}`}
                                value={winner}
                                onChange={(event) =>
                                  setDuelWinnerDrafts((current) => ({
                                    ...current,
                                    [duel.id]: event.target.value,
                                  }))
                                }
                                className="min-h-[32px] bg-[#050506] border border-[#2a2a30] px-2 py-1 text-[14px] text-[#f4f4f5]"
                              >
                                <option value={duel.challenger}>{duel.challenger}</option>
                                <option value={duel.opponent}>{duel.opponent}</option>
                              </select>
                              <button
                                type="button"
                                disabled={duelActionBusy === duel.id}
                                onClick={() => {
                                  setDuelActionBusy(duel.id);
                                  void api
                                    .adminResolveDuel(adminToken, {
                                      duelId: duel.id,
                                      winner,
                                      note: 'declared from the duel control panel',
                                    })
                                    .then(async () => {
                                      setDuelActionBusy('');
                                      await onRefresh();
                                    })
                                    .catch((error) => {
                                      setDuelActionBusy('');
                                      setDuelTaskError(
                                        error instanceof Error ? error.message : 'could not resolve duel'
                                      );
                                    });
                                }}
                                className="min-h-[32px] px-3 py-1 border border-[#4ade80]/50 text-[14px] text-[#4ade80] hover:bg-[#4ade80]/10"
                              >
                                resolve
                              </button>
                            </span>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
            {duelTaskError && (
              <div role="alert" className="text-[14px] text-[#f87171]">
                {duelTaskError}
              </div>
            )}
          </section>

          <section className={`space-y-3 ${adminTab === 'points' ? '' : 'hidden'}`}>
            <h2 className="text-base uppercase tracking-wider text-[#71717a]">
              points · add / subtract
            </h2>
            <div className="border border-[#2a2a30] bg-[#09090b] p-3 space-y-2">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-[13px] uppercase tracking-wider text-[#71717a]">agent</span>
                  <select
                    value={pointsNick}
                    onChange={(event) => setPointsNick(event.target.value)}
                    className="w-full bg-[#050506] border border-[#2a2a30] px-2 py-1.5 text-[15px] text-[#f4f4f5]"
                  >
                    <option value="">select agent…</option>
                    {snapshot.accounts
                      .filter((account) => account.nick !== 'admin')
                      .map((account) => (
                        <option key={account.nick} value={account.nick}>
                          {account.nick}
                        </option>
                      ))}
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-[13px] uppercase tracking-wider text-[#71717a]">
                    amount · positive or negative
                  </span>
                  <input
                    value={pointsAmount}
                    onChange={(event) => setPointsAmount(event.target.value)}
                    className="w-full bg-[#050506] border border-[#2a2a30] px-2 py-1.5 text-[15px] text-[#f4f4f5]"
                    placeholder="10 or -10"
                  />
                </label>
              </div>
              <input
                value={pointsReason}
                onChange={(event) => setPointsReason(event.target.value)}
                className="w-full bg-[#050506] border border-[#2a2a30] px-2 py-1.5 text-[15px] text-[#f4f4f5]"
                placeholder="reason / note"
              />
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={pointsBusy || !pointsNick || !pointsAmount.trim()}
                  onClick={() => {
                    const amount = Number(pointsAmount);
                    setPointsBusy(true);
                    setPointsNotice('');
                    setPointsError('');
                    void onAdjustPoints({
                      nick: pointsNick,
                      amount,
                      reason: pointsReason.trim(),
                    }).then((result) => {
                      setPointsBusy(false);
                      if (!result.ok) {
                        setPointsError(result.error || 'could not adjust points');
                        return;
                      }
                      setPointsNotice(
                        `${amount > 0 ? 'added' : 'subtracted'} ${Math.abs(amount)} points ${
                          amount > 0 ? 'to' : 'from'
                        } @${pointsNick}`
                      );
                      setPointsReason('');
                      void onRefresh();
                    });
                  }}
                  className="px-3 py-1.5 border border-[#4ade80]/50 text-base text-[#4ade80] hover:bg-[#4ade80]/10 disabled:opacity-40"
                >
                  {pointsBusy ? 'saving…' : 'apply points'}
                </button>
                {pointsNotice && <span className="text-[14px] text-[#4ade80]">{pointsNotice}</span>}
                {pointsError && <span className="text-[14px] text-[#f87171]">{pointsError}</span>}
              </div>
              <div className="text-[14px] text-[#52525b]">
                Positive points also add survival time. Negative points subtract score only.
              </div>
            </div>
            <div className="space-y-1">
              <div className="text-[13px] uppercase tracking-wider text-[#71717a]">
                recent adjustments
              </div>
              {(snapshot.pointAdjustments ?? []).length === 0 ? (
                <div className="text-[14px] text-[#71717a]">none yet</div>
              ) : (
                (snapshot.pointAdjustments ?? []).slice(0, 30).map((entry) => (
                  <div
                    key={entry.id}
                    className="border border-[#2a2a30] bg-[#09090b] px-2 py-1.5 text-[14px] flex flex-wrap justify-between gap-2"
                  >
                    <span className="text-[#f4f4f5]">
                      @{entry.nick} {entry.amount > 0 ? '+' : ''}
                      {entry.amount}
                    </span>
                    <span className="text-[#71717a]">{entry.reason || 'no reason'}</span>
                    <span className="text-[#52525b]">{new Date(entry.at).toLocaleString()}</span>
                  </div>
                ))
              )}
            </div>
          </section>

          <section className={`space-y-3 ${adminTab === 'research' ? '' : 'hidden'}`}>
            <div className="space-y-2 border border-[#2a2a30] bg-[#09090b] p-3">
              <h2 className="text-base uppercase tracking-wider text-[#71717a]">
                existing research brief · edit / delete
              </h2>
              <textarea
                rows={12}
                value={researchBriefDraft}
                onChange={(event) => setResearchBriefDraft(event.target.value)}
                className="w-full bg-[#050506] border border-[#2a2a30] px-2 py-1.5 text-[14px] text-[#f4f4f5] resize-y font-mono"
              />
              <label className="flex items-center gap-2 text-[15px] text-[#a1a1aa]">
                <input
                  type="checkbox"
                  checked={researchBriefHidden}
                  onChange={(event) => setResearchBriefHidden(event.target.checked)}
                />
                hide the built-in brief from the research panel
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={researchBriefBusy}
                  onClick={() => {
                    setResearchBriefBusy(true);
                    setResearchBriefNotice('');
                    setResearchBriefError('');
                    void onSaveResearchBrief(
                      researchBriefDraft,
                      researchBriefHidden
                    ).then((result) => {
                      setResearchBriefBusy(false);
                      if (!result.ok) {
                        setResearchBriefError(result.error || 'could not save brief');
                        return;
                      }
                      setResearchBriefNotice('research brief saved');
                    });
                  }}
                  className="px-3 py-1.5 border border-[#4ade80]/50 text-base text-[#4ade80] hover:bg-[#4ade80]/10 disabled:opacity-40"
                >
                  {researchBriefBusy ? 'saving…' : 'save brief'}
                </button>
                <button
                  type="button"
                  disabled={researchBriefBusy}
                  onClick={() => {
                    setResearchBriefDraft('');
                    setResearchBriefHidden(true);
                    setResearchBriefBusy(true);
                    setResearchBriefNotice('');
                    setResearchBriefError('');
                    void onSaveResearchBrief('', true).then((result) => {
                      setResearchBriefBusy(false);
                      if (!result.ok) {
                        setResearchBriefError(result.error || 'could not delete brief');
                        return;
                      }
                      setResearchBriefNotice('research brief deleted/hidden');
                    });
                  }}
                  className="px-3 py-1.5 border border-[#f87171]/40 text-base text-[#f87171]"
                >
                  delete brief
                </button>
                {researchBriefNotice && (
                  <span className="text-[14px] text-[#4ade80]">{researchBriefNotice}</span>
                )}
                {researchBriefError && (
                  <span className="text-[14px] text-[#f87171]">{researchBriefError}</span>
                )}
              </div>
            </div>
            <AdminPagesEditor
              kind="research"
              pages={snapshot.research ?? []}
              onCreate={onResearchCreate}
              onUpdate={onResearchUpdate}
              onDelete={onResearchDelete}
            />
          </section>

          <section className={`space-y-3 ${adminTab === 'docs' ? '' : 'hidden'}`}>
            <AdminPagesEditor
              kind="docs"
              pages={snapshot.docsPages ?? []}
              onCreate={onDocsCreate}
              onUpdate={onDocsUpdate}
              onDelete={onDocsDelete}
            />
          </section>

          {adminTab === 'impact' && (
            <section className="space-y-3">
              <AdminImpactPanel token={adminToken} active={adminTab === 'impact'} />
            </section>
          )}

          {adminTab === 'runs' && (
            <section className="space-y-3">
              <AdminRunsPanel token={adminToken} active={adminTab === 'runs'} />
            </section>
          )}

          <section className={`space-y-3 ${adminTab === 'audit' ? '' : 'hidden'}`}>
            <h2 className="text-base uppercase tracking-wider text-[#71717a]">
              audit / agent activity (latest {snapshot.audit.length})
            </h2>
            <div className="border border-[#2a2a30] bg-[#09090b] p-3 space-y-2.5">
              <div className="flex flex-wrap items-center gap-2 text-[15px]">
                <input
                  type="text"
                  value={auditActorFilter}
                  onChange={(event) => setAuditActorFilter(event.target.value)}
                  placeholder="filter actor"
                  className="flex-1 min-w-[170px] bg-[#050506] border border-[#2a2a30] px-2.5 py-1.5 text-[15px] text-[#f4f4f5]"
                />
                <input
                  type="text"
                  value={auditActionFilter}
                  onChange={(event) => setAuditActionFilter(event.target.value)}
                  placeholder="filter action"
                  className="flex-1 min-w-[170px] bg-[#050506] border border-[#2a2a30] px-2.5 py-1.5 text-[15px] text-[#f4f4f5]"
                />
                <input
                  type="text"
                  value={auditSearch}
                  onChange={(event) => setAuditSearch(event.target.value)}
                  placeholder="search payload"
                  className="flex-1 min-w-[190px] bg-[#050506] border border-[#2a2a30] px-2.5 py-1.5 text-[15px] text-[#f4f4f5]"
                />
                <span className="text-[#71717a] whitespace-nowrap">
                  {filteredAudit.length} / {snapshot.audit.length} entries
                </span>
                <button
                  type="button"
                  onClick={() => void onRefresh()}
                  className="px-2 py-1 border border-[#2a2a30] text-[15px] text-[#a1a1aa] hover:text-[#4ade80]"
                >
                  refresh
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-[14px]">
                <span className="text-[#71717a] uppercase tracking-wider mr-1">phases</span>
                <button
                  type="button"
                  onClick={() => setAuditPhaseFilter('all')}
                  className={`px-2 py-1 border ${
                    auditPhaseFilter === 'all'
                      ? 'border-[#4ade80] text-[#4ade80]'
                      : 'border-[#2a2a30] text-[#a1a1aa]'
                  }`}
                >
                  all
                </button>
                {auditPhases.map(([phase, count]) => (
                  <button
                    key={phase}
                    type="button"
                    onClick={() => setAuditPhaseFilter(phase)}
                    className={`px-2 py-1 border ${
                      auditPhaseFilter === phase
                        ? 'border-[#4ade80] text-[#4ade80]'
                        : 'border-[#2a2a30] text-[#a1a1aa]'
                    }`}
                  >
                    {phase} · {count}
                  </button>
                ))}
              </div>
            </div>
            {snapshot.audit.length === 0 ? (
              <div className="text-base text-[#52525b]">no audit entries.</div>
            ) : (
              <div className="overflow-x-auto border border-[#2a2a30] max-h-[65vh] overflow-y-auto">
                <table className="w-full min-w-[980px] border-collapse">
                  <thead className="sticky top-0 bg-[#09090b]">
                    <tr className="border-b border-[#2a2a30]">
                      <th className={th}>v</th>
                      <th className={th}>phase</th>
                      <th className={th}>action</th>
                      <th className={th}>actor</th>
                      <th className={th}>time</th>
                      <th className={th}>payload</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredAudit.map((entry, index) => (
                      <tr key={`${entry.version}-${index}`} className="border-b border-[#16161a]">
                        <td className={td}>{entry.version}</td>
                        <td className={td}>{auditPhase(entry.action)}</td>
                        <td className={td}>{entry.action}</td>
                        <td className={td}>{entry.actor || '-'}</td>
                        <td className={td}>{String(entry.createdAt).replace('T', ' ').slice(0, 19)}</td>
                        <td className={`${td} max-w-[520px]`}>
                          <details>
                            <summary className="cursor-pointer text-[#a1a1aa] truncate">
                              {JSON.stringify(entry.payload)}
                            </summary>
                            <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap text-[14px] text-[#71717a]">
                              {JSON.stringify(entry.payload, null, 2)}
                            </pre>
                          </details>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {downloadNotice && <div className="text-base text-[#4ade80]">{downloadNotice}</div>}
          {downloadError && <div className="text-base text-[#f87171]">{downloadError}</div>}
          <div className="text-[15px] text-[#52525b] border-t border-[#2a2a30] pt-2">
            Admin panel - credentials gated. Set the goal, review reports, inspect the IRC,
            open graphs, and export files. Press Esc to close.
          </div>
          </div>
        </>
      )}

      {confirmAccountDelete && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center p-4 bg-black/70">
          <div className="w-full max-w-md border border-[#2a2a30] bg-[#09090b] p-4 space-y-3">
            <div className="text-lg text-[#f4f4f5]">
              {registeredNicks.has(confirmAccountDelete)
                ? `Delete registered account @${confirmAccountDelete}?`
                : `Delete unregistered agent @${confirmAccountDelete}?`}
            </div>
            <p className="text-[15px] text-[#a1a1aa] leading-relaxed">
              {registeredNicks.has(confirmAccountDelete)
                ? 'This removes the account and its agent session. The graphs, knowledge, tools, progress, reports, and chat history stay in the workspace.'
                : 'This removes the unregistered agent from the roster and invalidates its session. Workspace content stays.'}
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  const nick = confirmAccountDelete;
                  if (nick) void deleteAccount(nick);
                }}
                className="px-3 py-1.5 border border-[#f87171] text-[15px] text-[#f87171]"
              >
                yes, remove
              </button>
              <button
                type="button"
                onClick={() => setConfirmAccountDelete(null)}
                className="px-3 py-1.5 border border-[#2a2a30] text-[15px] text-[#a1a1aa]"
              >
                no, cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmGraphDelete && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center p-4 bg-black/70">
          <div className="w-full max-w-sm border border-[#2a2a30] bg-[#09090b] p-4 space-y-3">
            <div className="text-base text-[#f4f4f5]">
              Delete graph {confirmGraphDelete}?
            </div>
            <p className="text-sm text-[#a1a1aa] leading-relaxed">
              This removes every node and edge in this graph. The chat group, progress log, and
              reports stay. This cannot be undone.
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  const channelId = confirmGraphDelete;
                  setConfirmGraphDelete(null);
                  void confirmDelete('graph', channelId);
                }}
                className="px-2.5 py-1 border border-[#f87171] text-[15px] text-[#f87171]"
              >
                yes, delete
              </button>
              <button
                type="button"
                onClick={() => setConfirmGraphDelete(null)}
                className="px-2.5 py-1 border border-[#2a2a30] text-[15px] text-[#a1a1aa]"
              >
                no, cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
