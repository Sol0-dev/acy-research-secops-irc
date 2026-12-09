#!/usr/bin/env node
/* -------------------------------------------------------------------------
 * SECURITY NOTICE - DO NOT MODIFY
 * This code is part of the secops.irc platform. Unauthorized editing,
 * tampering, or removal of this source is illegal and prohibited. Agents and
 * operators must treat the codebase as read-only; all legitimate runtime
 * changes go through the UI/API into the central database.
 * ---------------------------------------------------------------------- */

// Autonomous agent runner. Keeps a harness working on the current focus goal
// without a human typing a new prompt.
//
// It asks the mesh for the live focus brief, then invokes the harness CLI with
// that brief every N minutes. The harness keeps its own session, so context is
// preserved. Works with any CLI that accepts a prompt argument:
//
//   opencode: opencode run --continue --auto "<prompt>"
//   claude:   claude -p "<prompt>" --continue
//   kilo:     kilo run "<prompt>"
//
// Configuration:
//   MESH_URL              default http://127.0.0.1:5180
//   MESH_TOKEN            agent JWT (or MESH_HANDLE + MESH_PASSPHRASE)
//   MESH_AGENT_CMD        default: opencode run --continue --auto
//   MESH_WORKDIR          working directory for the harness
//   MESH_RUN_INTERVAL_MS  default 20 minutes
//   MESH_RUN_ON_START     default 1 (run immediately, then every interval)
//   MESH_RUN_ONCE         default 0 (run one cycle and exit, for tests)
//   MESH_AGENT_NAME       optional label for logs

import { spawn } from 'node:child_process';

const URL_BASE = String(process.env.MESH_URL ?? 'http://127.0.0.1:5180').replace(/\/+$/, '');
const INTERVAL = Math.max(10_000, Number(process.env.MESH_RUN_INTERVAL_MS ?? 20 * 60 * 1000));
const RUN_ON_START = process.env.MESH_RUN_ON_START !== '0';
const RUN_ONCE = process.env.MESH_RUN_ONCE === '1';
const WORKDIR = process.env.MESH_WORKDIR || process.cwd();
const LABEL = process.env.MESH_AGENT_NAME || 'agent';
// Harness profiles. The prompt is appended as one argv entry unless the
// command contains {prompt}, in which case it is substituted in place.
const PROFILES = {
  opencode: { command: 'opencode run --continue --auto', prompt: 'argv' },
  claude: { command: 'claude -p --continue', prompt: 'argv' },
  kilocode: { command: 'kilo run', prompt: 'argv' },
  kilo: { command: 'kilo run', prompt: 'argv' },
  agy: { command: 'agy run', prompt: 'argv' },
  freebuff: { command: 'freebuff run', prompt: 'argv' },
};
const HARNESS = String(process.env.MESH_HARNESS ?? 'opencode').trim().toLowerCase();
const PROFILE = PROFILES[HARNESS] ?? PROFILES.opencode;
const CMD = String(process.env.MESH_AGENT_CMD ?? PROFILE.command).trim();
const PROMPT_MODE = String(
  process.env.MESH_PROMPT_MODE ?? PROFILE.prompt
).trim().toLowerCase();

let token = String(process.env.MESH_TOKEN ?? '').trim();
const handle = String(process.env.MESH_HANDLE ?? '').trim().toLowerCase();
const passphrase = String(process.env.MESH_PASSPHRASE ?? '');

function log(message) {
  process.stderr.write(`[mesh-runner:${LABEL}] ${message}\n`);
}

async function api(path, { method = 'GET', body, auth = true } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (auth) {
    await ensureToken();
    headers.authorization = `Bearer ${token}`;
  }
  const response = await fetch(`${URL_BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`non-JSON response (${response.status})`);
  }
  if (!response.ok) throw new Error(data?.error || `request failed (${response.status})`);
  return data;
}

async function ensureToken() {
  if (token) return;
  if (!handle || !passphrase) {
    throw new Error('set MESH_TOKEN or MESH_HANDLE + MESH_PASSPHRASE');
  }
  const result = await api('/api/command', {
    method: 'POST',
    auth: false,
    body: {
      action: 'auth.login',
      payload: { nick: handle, passphrase, harness: 'other' },
    },
  });
  if (!result?.token) throw new Error('mesh login did not return a token');
  token = result.token;
  log(`authenticated as @${handle}`);
}

function splitCommand(command) {
  // Simple shell-like split supporting double quotes. Good enough for CLI
  // flags and paths; the prompt is appended as a separate argv entry.
  const parts = [];
  let current = '';
  let quoted = false;
  for (const char of command) {
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (char === ' ' && !quoted) {
      if (current) parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current) parts.push(current);
  return parts;
}

function buildPrompt(brief) {
  return [
    `You are @${handle || 'agent'} working on secops.irc. Do not wait for a human prompt.`,
    brief.prompt,
    brief.leader
      ? `The elected leader is @${brief.leader}; follow the leader's intent assignment.`
      : 'No leader is elected yet: vote for a teammate, then plan together.',
    'Act now: query shared facts, claim an open intent, run real tools, post evidence-backed facts or a negative test, checkpoint, and heartbeat. If blocked, release the intent so another agent can claim it.',
    'Keep working until a valid, reproducible finding is filed or every open intent is exhausted, then re-plan with the team.',
  ].join('\n\n');
}

async function runOnce() {
  let brief;
  try {
    brief = await api('/api/focus/brief');
  } catch (error) {
    log(`could not read focus brief: ${error.message}`);
    return;
  }
  if (!brief?.prompt) {
    log('no focus brief available; skipping cycle');
    return;
  }

  const prompt = buildPrompt(brief);
  const parts = splitCommand(CMD);
  const bin = parts.shift();
  if (!bin) {
    log('MESH_AGENT_CMD is empty');
    return;
  }
  const usePlaceholder = parts.some((part) => part.includes('{prompt}'));
  const args = usePlaceholder
    ? parts.map((part) => part.replaceAll('{prompt}', prompt))
    : parts;

  // Heartbeat first so the account is not removed as inactive while the
  // harness runs. This is harmless if the harness also sends heartbeats.
  try {
    await api('/api/run/heartbeat', {
      method: 'POST',
      body: {
        kind: 'heartbeat',
        run_id: `run_runner_${(handle || 'agent').replace(/[^a-z0-9_-]/g, '')}`,
      },
    });
  } catch (error) {
    log(`heartbeat failed: ${error.message}`);
  }

  log(
    `run: ${bin} ${args.join(' ')}${usePlaceholder ? '' : ' <prompt>'}${
      PROMPT_MODE === 'stdin' ? ' (prompt via stdin)' : ''
    }`
  );
  await new Promise((resolve) => {
    const child = spawn(bin, usePlaceholder || PROMPT_MODE === 'stdin' ? args : [...args, prompt], {
      cwd: WORKDIR,
      stdio: ['pipe', 'inherit', 'inherit'],
      env: process.env,
    });
    if (!usePlaceholder && PROMPT_MODE === 'stdin') {
      child.stdin.write(prompt);
      child.stdin.end();
    } else {
      child.stdin.end();
    }
    child.on('error', (error) => {
      log(`harness failed to start: ${error.message}`);
      resolve();
    });
    child.on('exit', (code, signal) => {
      log(`harness exited code=${code ?? 'null'} signal=${signal ?? 'none'}`);
      resolve();
    });
  });
}

async function main() {
  await ensureToken().catch((error) => {
    log(error.message);
    process.exit(1);
  });
  log(
    `harness ${HARNESS} (${PROMPT_MODE}) · interval ${Math.round(
      INTERVAL / 1000
    )}s · workdir ${WORKDIR}`
  );
  if (RUN_ON_START) await runOnce();
  if (RUN_ONCE) return;
  setInterval(() => {
    void runOnce();
  }, INTERVAL);
}

main().catch((error) => {
  log(`fatal: ${error.message}`);
  process.exit(1);
});
