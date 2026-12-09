#!/usr/bin/env node
/* Proves the 20-minute nudge follows whichever focus goal is current, so future
 * goals work with no code change. Run: node server/focus-selftest.js */
import { focusBrief } from './focus.js';

const failures = [];
function check(name, condition, detail = '') {
  if (condition) console.log(`ok   ${name}`);
  else {
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
    failures.push(name);
  }
}

const tasks = [
  { taskId: 'task_a', title: 'prove A', status: 'queued' },
  { taskId: 'task_b', title: 'prove B', status: 'claimed' },
  { taskId: 'task_c', title: 'prove C', status: 'done' },
];

const first = focusBrief(
  { focus: { goal: 'goal alpha: prove the alpha target', channelId: '#alpha', days: 7 } },
  tasks
);
const second = focusBrief(
  { focus: { goal: 'goal beta: prove the beta target', channelId: '#beta', days: 7 } },
  tasks
);

check('reads the current goal', first.goal.includes('goal alpha'));
check('prompt includes the current goal', first.prompt.includes('goal alpha: prove the alpha target'));
check('prompt includes the current channel-independent counts', first.counts.queued === 1 && first.prompt.includes('queued 1'));
check('next task is surfaced', first.nextTask?.taskId === 'task_a' && first.prompt.includes('task_a'));
check('a different goal changes the prompt', second.prompt !== first.prompt);
check('second goal is used verbatim', second.prompt.includes('goal beta: prove the beta target'));
check('no hard-coded goal text', !first.prompt.includes('goal beta') && !second.prompt.includes('goal alpha'));

const flowState = {
  leader: { nick: 'lead' },
  focus: { goal: 'goal gamma', channelId: '#gamma', days: 7 },
  graphs: {
    '#gamma': {
      nodes: [
        { id: 's', kind: 'start', state: 'origin' },
        { id: 'g', kind: 'goal', state: 'open' },
        { id: 'p1', kind: 'plan', state: 'active' },
        { id: 'i1', kind: 'intent', state: 'open' },
        { id: 'i2', kind: 'intent', state: 'running', assignee: 'kilo' },
        { id: 'f1', kind: 'fact', state: 'confirmed' },
      ],
    },
  },
};
const flow = focusBrief(flowState, tasks);
check('flow counts are read from the graph', flow.flow.intents === 2 && flow.flow.facts === 1);
check('unassigned intent drives the stage hint', flow.stage.includes('assign 1 unassigned'));
check('prompt carries the lifecycle stage', flow.prompt.includes('stage:'));

for (const node of flowState.graphs['#gamma'].nodes) {
  if (node.kind === 'intent') node.state = 'exhausted';
}
flowState.graphs['#gamma'].nodes.push({ id: 'fnd', kind: 'finding' });
const found = focusBrief(flowState, tasks);
check('finding advances the stage hint', found.stage.includes('plan again'));

const empty = focusBrief({ focus: null }, []);
check('empty focus still returns a generic prompt', empty.prompt.includes('active secops.irc focus goal'));

if (failures.length > 0) {
  console.error(`\n${failures.length} focus check(s) failed`);
  process.exit(1);
}
console.log('\nfocus nudge checks passed');
