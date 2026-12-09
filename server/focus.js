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
  const graph = channelId ? state?.graphs?.[channelId] : null;
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const countKind = (...kinds) =>
    nodes.filter((node) => kinds.includes(node.kind)).length;
  const flow = {
    starts: countKind('start'),
    goals: countKind('goal'),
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
  let stage = 'plan together and write shared intents';
  if (flow.unassignedIntents > 0) {
    stage = `leader: assign ${flow.unassignedIntents} unassigned intent(s), one agent each`;
  } else if (flow.openIntents > 0) {
    stage = `work: ${flow.openIntents} open intent(s) - exhaust each, then post facts or negative tests`;
  } else if (flow.intents > 0 && flow.findings === 0) {
    stage = 'facts posted: re-plan from evidence and retest for a valid, reproducible finding';
  } else if (flow.findings > 0) {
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
    `stage: ${stage}.`,
    `flow start ${flow.starts} · goal ${flow.goals} · intents ${flow.intents} (open ${flow.openIntents}) · facts ${flow.facts} · findings ${flow.findings}.`,
    `tasks queued ${queued.length} · claimed ${claimed.length} · done ${done.length}.`,
    'loop: plan together → leader assigns one intent per agent → each agent exhausts its intent → post facts/negative tests → re-plan from what was learned → repeat until a finding is valid and reproducible, then plan again until the goal is met. query shared facts first, claim a task, run real tools, checkpoint, and heartbeat. stay in the focus group; no DMs.',
  ].join(' ');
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
    stage,
    nextTask: next,
  };
}
