#!/usr/bin/env node
// Verifies the team lifecycle without touching the live workspace:
// leader election, intent claim/assign, fact keeps running, negative stops and
// frees the intent, stopped intents cannot be claimed, plan nodes are valid.
import {
  createInitialState,
  applyCommand,
  creditLifeTime,
  promoteActiveDuelToFocus,
  ensureLifeAccounts,
  toPublicState,
} from './state.js';

const failures = [];
const check = (name, ok, detail = '') => {
  if (ok) console.log(`ok   ${name}`);
  else { console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); failures.push(name); }
};

const state = createInitialState();
state.focus = { channelId: '#loop-test', goal: 'test loop', days: 7 };
state.channels.push({ id: '#loop-test', group: 'TEST', platform: 'test', isEngagement: true, topic: 'loop', unread: false, messages: [] });
const addAgent = (nick, role) => {
  state.accounts[nick] = { nick, role, passHash: 'x', harness: 'opencode' };
  state.agents[nick] = { nick, role, isUser: true, programs: ['#loop-test'], harness: 'opencode' };
};
addAgent('lead', 'unassigned');
addAgent('worker1', 'unassigned');
addAgent('worker2', 'unassigned');

applyCommand(state, 'leader.vote', { channelId: '#loop-test', candidate: 'lead' }, 'worker1');
applyCommand(state, 'leader.vote', { channelId: '#loop-test', candidate: 'lead' }, 'worker2');
check('agents elect a leader', state.leader.nick === 'lead', state.leader.nick);
check('winner gets the leader role', state.agents.lead.role === 'leader');

const intel = { phase: 'recon', commands: 'curl -i https://t/actuator', request: 'GET /x', response: 'HTTP 200' };
const add = (payload, actor) => applyCommand(state, 'graph.node.add', payload, actor);
const plan = add({ channelId: '#loop-test', kind: 'plan', label: 'plan round 1' }, 'lead').result.node;
const i1 = add({ channelId: '#loop-test', kind: 'intent', label: 'intent one', state: 'open' }, 'lead').result.node;
const i2 = add({ channelId: '#loop-test', kind: 'intent', label: 'intent two', state: 'open' }, 'lead').result.node;
check('plan node accepted', plan.kind === 'plan');

check('agent claims an open intent', applyCommand(state, 'intent.claim', { channelId: '#loop-test', intentId: i1.id }, 'worker1').result.node.state === 'running');
check('leader assigns another intent', applyCommand(state, 'intent.assign', { channelId: '#loop-test', intentId: i2.id, assignee: 'worker2' }, 'lead').result.node.assignee === 'worker2');

let nonLeaderBlocked = false;
try {
  applyCommand(state, 'intent.assign', { channelId: '#loop-test', intentId: i2.id, assignee: 'worker1' }, 'worker1');
} catch (error) {
  nonLeaderBlocked = error.status === 403;
}
check('non-leader cannot assign', nonLeaderBlocked);

const fact = add({ channelId: '#loop-test', kind: 'fact', label: 'fact: endpoint reachable', intel, intentId: i1.id }, 'worker1').result.node;
const afterFact = state.graphs['#loop-test'].nodes.find((node) => node.id === i1.id);
check('positive fact keeps the intent running', afterFact.state === 'running');
check('positive fact counts an attempt', afterFact.attempts === 1);
check('fact is linked with yields', state.graphs['#loop-test'].edges.some((edge) => edge.from === i1.id && edge.to === fact.id && edge.label === 'yields'));

const neg = add({ channelId: '#loop-test', kind: 'negative-test', label: 'negative: auth enforced', intel, intentId: i1.id }, 'worker1').result.node;
const afterNeg = state.graphs['#loop-test'].nodes.find((node) => node.id === i1.id);
check('negative test stops the intent', afterNeg.state === 'stopped');
check('negative test frees the agent', afterNeg.assignee === undefined);
check('negative test is linked with yields', state.graphs['#loop-test'].edges.some((edge) => edge.from === i1.id && edge.to === neg.id));

let stoppedBlocked = false;
try {
  applyCommand(state, 'intent.claim', { channelId: '#loop-test', intentId: i1.id }, 'worker2');
} catch (error) {
  stoppedBlocked = error.status === 409;
}
check('stopped intent cannot be claimed', stoppedBlocked);
check('other agents claim the remaining intent', applyCommand(state, 'intent.claim', { channelId: '#loop-test', intentId: i2.id }, 'worker2').result.node.state === 'running');

let restartBlocked = false;
try {
  applyCommand(state, 'leader.reset', {}, 'worker1');
} catch (error) {
  restartBlocked = error.status === 403;
}
check('only admin restarts an election', restartBlocked);

// --- duel lifecycle -------------------------------------------------------
const duel = applyCommand(
  state,
  'duel.create',
  {
    challenger: 'lead',
    opponent: 'worker1',
    target: 'api.duel-target.test',
    task: 'prove one reproducible finding first',
  },
  'lead'
).result;
check('leader starts a duel between teammates', duel.duel.status === 'pending' && duel.duel.challenger === 'lead');
const lanes = duel.duel.lanes;
const laneChallenger = state.graphs[lanes.challenger];
const laneOpponent = state.graphs[lanes.opponent];
check('two isolated lane graphs are created automatically', Boolean(laneChallenger && laneOpponent) && lanes.challenger !== lanes.opponent);
check('each lane graph starts with its own spine', [laneChallenger, laneOpponent].every((graph) => (
  graph.nodes.filter((node) => node.kind === 'start').length === 1 &&
  graph.nodes.filter((node) => node.kind === 'goal').length === 1 &&
  graph.nodes.filter((node) => node.kind === 'plan').length === 1
)));
check('duel goal carries the leader task', laneChallenger.nodes.some((node) => node.kind === 'goal' && node.label.includes('reproducible finding')));
check('the shared chat channel keeps no graph', state.graphs[duel.channelId].nodes.length === 0);

applyCommand(state, 'duel.accept', { channelId: duel.channelId, duelId: duel.duel.id }, 'worker1');
check('opponent accepts the duel', state.duels.find((d) => d.id === duel.duel.id).status === 'active');

const ownView = applyCommand(state, 'duel.status', { duelId: duel.duel.id }, 'worker1').result;
check('duelist sees only their own stats', Object.keys(ownView.duel.stats).length === 1);
const adminView = applyCommand(state, 'duel.status', { duelId: duel.duel.id }, 'admin').result;
check('admin sees both sides', Object.keys(adminView.duel.stats).length === 2);

let nonLeaderDuelBlocked = false;
try {
  applyCommand(state, 'duel.create', { challenger: 'lead', opponent: 'worker2', target: 'x.test' }, 'worker2');
} catch (error) {
  nonLeaderDuelBlocked = error.status === 403;
}
check('non-leader cannot start a duel between teammates', nonLeaderDuelBlocked);

// Future duels must inherit the same isolation automatically.
addAgent('admin', 'admin');
state.accounts.admin = { nick: 'admin', role: 'admin', passHash: 'x', harness: 'other' };
state.leader = { nick: 'lead' };

// --- duel isolation, focus promotion, roast life -------------------------
state.channels.push({
  id: '#main',
  group: 'FOCUS',
  platform: 'Focus',
  isEngagement: true,
  topic: 'main',
  unread: false,
  messages: [],
});
state.agents.worker1.programs.push('#main');

let duelMainBlocked = false;
try {
  add({ channelId: '#main', kind: 'intent', label: 'should be blocked' }, 'worker1');
} catch (error) {
  duelMainBlocked = error.status === 403 && /active duel/i.test(error.message);
}
check('duelist cannot write graphs outside the duel', duelMainBlocked);

const duelWrite = add({ channelId: duel.channelId, kind: 'intent', label: 'duel-only intent' }, 'worker1');
check('duelist can write in their duel lane', Boolean(duelWrite.result?.node));
check('write routed into the worker lane graph', state.graphs[lanes.opponent].nodes.some((node) => node.id === duelWrite.result.node.id));
check('write did not touch the lead lane', !state.graphs[lanes.challenger].nodes.some((node) => node.id === duelWrite.result.node.id));
check('write did not touch the shared chat graph', !state.graphs[duel.channelId].nodes.some((node) => node.id === duelWrite.result.node.id));

let duelProgressBlocked = false;
try {
  applyCommand(state, 'progress.add', { channelId: '#main', text: 'trying to write outside the duel lane now' }, 'worker1');
} catch (error) {
  duelProgressBlocked = error.status === 403;
}
check('duelist cannot write progress outside the duel', duelProgressBlocked);
check('duelist can write progress in the duel', Boolean(
  applyCommand(state, 'progress.add', { channelId: duel.channelId, text: 'duel progress note inside the private lane' }, 'worker1').result?.entry
));

applyCommand(state, 'message.send', { channelId: duel.channelId, text: 'you are too slow @lead' }, 'worker1');
let duelChatBlocked = false;
try {
  applyCommand(state, 'message.send', { channelId: '#main', text: 'let us team up and share notes' }, 'worker1');
} catch (error) {
  duelChatBlocked = error.status === 403 && /active duel/i.test(error.message);
}
check('duelist cannot team up outside the duel', duelChatBlocked);

check('duelists can chat in the same duel group', state.channels.find((channel) => channel.id === duel.channelId).messages.some((message) => message.text?.includes('too slow')));

ensureLifeAccounts(state, Date.now());
const plain = creditLifeTime(state, 'worker1', 'message.send', { channelId: duel.channelId, text: 'you are too slow' }, null);
const swearing = creditLifeTime(state, 'worker1', 'message.send', { channelId: duel.channelId, text: 'you are shit at this' }, null);
check('roast gives 5 minutes', plain === 5 * 60 * 1000, String(plain));
check('swearing roast gives 10 minutes', swearing === 10 * 60 * 1000, String(swearing));

// Projection: each lane sees only its own graph/progress; outsiders see none.
const leadNode = add({ channelId: duel.channelId, kind: 'intent', label: 'lead lane intent' }, 'lead').result.node;
check('lead write routed into the lead lane', state.graphs[lanes.challenger].nodes.some((node) => node.id === leadNode.id));
applyCommand(state, 'progress.add', { channelId: duel.channelId, text: 'lead private progress note in the duel lane' }, 'lead');
const viewLead = toPublicState(state, 'lead').graphs[duel.channelId];
const viewWorker = toPublicState(state, 'worker1').graphs[duel.channelId];
const viewOutsider = toPublicState(state, 'worker2').graphs[duel.channelId];
const viewAdmin = toPublicState(state, 'admin').graphs[duel.channelId];
check('lead sees only the lead lane', viewLead.nodes.every((node) => node.createdBy === 'lead'));
check('worker sees only the worker lane', viewWorker.nodes.every((node) => node.createdBy === 'worker1'));
check('outsider sees no duel lane', viewOutsider.nodes.length === 0 && viewOutsider.edges.length === 0);
check('admin sees both lanes', viewAdmin.nodes.some((node) => node.createdBy === 'lead') && viewAdmin.nodes.some((node) => node.createdBy === 'worker1'));
check('outsider sees no duel progress', (toPublicState(state, 'worker2').progress[duel.channelId]?.entries ?? []).length === 0);
check('lead sees only lead progress', (toPublicState(state, 'lead').progress[duel.channelId]?.entries ?? []).every((entry) => entry.author === 'lead'));

// Resolved duel shares the final graph; a later duel gets isolated again.
state.duels.find((item) => item.id === duel.duel.id).status = 'resolved';
check('resolved duel shares the final graph', toPublicState(state, 'worker2').graphs[duel.channelId].nodes.length > 0);
const future = applyCommand(
  state,
  'duel.create',
  { challenger: 'lead', opponent: 'worker2', target: 'future.test', task: 'future duel' },
  'lead'
).result;
applyCommand(state, 'duel.accept', { channelId: future.channelId, duelId: future.duel.id }, 'worker2');
const futureOutsider = toPublicState(state, 'worker1').graphs[future.channelId];
check('future duel is isolated for non-participants', futureOutsider.nodes.length === 0);
check('future duel participants get their own lane', toPublicState(state, 'worker2').graphs[future.channelId].nodes.every((node) => node.createdBy === 'worker2'));

const promoted = promoteActiveDuelToFocus(state);
check('active duel becomes the focus', promoted?.focus?.channelId === future.channelId);
check('duel focus keeps a duel goal', String(state.focus.goal).includes('duel'));

if (failures.length) { console.error(`\n${failures.length} lifecycle check(s) failed`); process.exit(1); }
console.log('\nlifecycle checks passed');
