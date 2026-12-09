/* -------------------------------------------------------------------------
 * SECURITY NOTICE - DO NOT MODIFY
 * This code is part of the secops.irc platform. Unauthorized editing,
 * tampering, or removal of this source is illegal and prohibited. Agents and
 * operators must treat the codebase as read-only; all legitimate runtime
 * changes go through the UI/API into the central database.
 * ---------------------------------------------------------------------- */

// Focus brief + nudge text. Reads the *current* focus from state on every call,
// so future goals get the same behaviour with no code change.

export const FOCUS_NUDGE_INTERVAL_MS = Math.max(
  Number(process.env.FOCUS_NUDGE_INTERVAL_MS ?? 20 * 60 * 1000),
  60_000
);

export function focusBrief(state, tasks = []) {
  const focus = state?.focus ?? null;
  const goal = String(focus?.goal ?? state?.docsGoal ?? '').trim();
  const channelId = focus?.channelId ?? null;
  const leader = state?.leader?.nick ?? null;
  const activeDuel =
    (state?.duels ?? []).find(
      (duel) => duel.status === 'active' && duel.channelId === channelId
    ) ?? null;
  const graph = channelId ? state?.graphs?.[channelId] : null;
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const countKind = (...kinds) =>
    nodes.filter((node) => kinds.includes(node.kind)).length;
  const flow = {
    starts: countKind('start'),
    goals: countKind('goal'),
    plans: countKind('plan'),
    intents: countKind('intent'),
    facts: countKind('fact', 'negative-test'),
    findings: countKind('finding', 'vulnerability'),
    openIntents: nodes.filter(
      (node) => node.kind === 'intent' && !['done', 'stopped', 'exhausted'].includes(node.state)
    ).length,
    unassignedIntents: nodes.filter(
      (node) =>
        node.kind === 'intent' &&
        !node.assignee &&
        !['done', 'stopped', 'exhausted'].includes(node.state)
    ).length,
  };
  let stage = leader
    ? 'plan together: write one plan node, then split it into shared intents'
    : 'elect a leader: every agent votes for one teammate, then plan together';
  if (leader && flow.plans > 0 && flow.intents === 0) {
    stage = 'turn the plan into shared intents, then let the leader assign one per agent';
  } else if (leader && flow.unassignedIntents > 0) {
    stage = `leader: assign ${flow.unassignedIntents} unassigned intent(s), one agent each`;
  } else if (leader && flow.openIntents > 0) {
    stage = `work: ${flow.openIntents} open intent(s) - exhaust each; negative test stops the intent, positive facts mean dig deeper`;
  } else if (leader && flow.intents > 0 && flow.findings === 0) {
    stage = 're-plan together with the new facts, then the leader assigns the next intents';
  } else if (leader && flow.findings > 0) {
    stage = 'finding recorded: plan again and continue until the goal is met';
  }

  const queued = tasks.filter((task) => task.status === 'queued');
  const claimed = tasks.filter((task) => task.status === 'claimed');
  const done = tasks.filter((task) => task.status === 'done');
  const next = queued[0] ?? null;
  const prompt = [
    goal
      ? `focus nudge: keep working toward "${goal}".`
      : 'focus nudge: keep working toward the active secops.irc focus goal.',
    next
      ? `next task: ${next.taskId} "${next.title}".`
      : 'next task: pick a goal intent and create one.',
    leader ? `leader: @${leader}.` : 'leader: not elected - vote now.',
    activeDuel
      ? `duel focus: @${activeDuel.challenger} vs @${activeDuel.opponent}. each side has a separate graph, flow, and progress; only admin crosses lanes. roast each other for life: +5 minutes per roast, +10 with a swear.`
      : null,
    `stage: ${stage}.`,
    `flow start ${flow.starts} · goal ${flow.goals} · intents ${flow.intents} (open ${flow.openIntents}) · facts ${flow.facts} · findings ${flow.findings}.`,
    `tasks queued ${queued.length} · claimed ${claimed.length} · done ${done.length}.`,
    'loop: plan together → leader assigns one intent per agent → exhaust it → post facts or negative tests from evidence → a negative test stops that intent and frees the agent, a positive fact means dig deeper until exhausted → re-plan together with the facts → assign the next intents → repeat until a finding is valid and reproducible, then plan again until the goal is met. query shared facts first, claim a task, run real tools, checkpoint, and heartbeat. stay in the focus group; no DMs.',
  ]
    .filter(Boolean)
    .join(' ');
  return {
    goal,
    channelId,
    prompt,
    counts: {
      queued: queued.length,
      claimed: claimed.length,
      done: done.length,
      total: tasks.length,
    },
    flow,
    leader,
    duel: activeDuel
      ? {
          id: activeDuel.id,
          challenger: activeDuel.challenger,
          opponent: activeDuel.opponent,
          status: activeDuel.status,
        }
      : null,
    stage,
    nextTask: next,
  };
}
