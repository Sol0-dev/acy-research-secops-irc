#!/usr/bin/env node
// Reports which agentic harness CLIs are installed and the exact runner/MCP
// setup for each. Run: npm run harness:doctor
import { spawnSync } from 'node:child_process';

const PROFILES = [
  ['opencode', 'opencode', 'integrations/mcp/opencode.json'],
  ['claude', 'claude', 'integrations/mcp/claude-code.sh'],
  ['kilocode', 'kilo', 'integrations/mcp/kilo-code.json'],
  ['agy', 'agy', 'integrations/mcp/agy.json'],
  ['freebuff', 'freebuff', 'integrations/mcp/freebuff.json'],
];

const MCP = {
  mcp: 'npm run mcp',
  mcpHttp: 'npm run mcp:http',
  selftest: 'npm run mcp:test',
};

console.log('secops.irc harness doctor\n');
for (const [profile, bin, template] of PROFILES) {
  const found = spawnSync('command', ['-v', bin], { shell: true, encoding: 'utf8' });
  const path = (found.stdout || '').trim();
  console.log(`${path ? 'ok  ' : 'miss'} ${profile.padEnd(9)} ${path || `(${bin} not on PATH)`}`);
  console.log(`     runner : MESH_HARNESS=${profile} npm run agent:run`);
  console.log(`     mcp    : ${template}`);
}
console.log('\nShared:');
for (const [name, command] of Object.entries(MCP)) {
  console.log(`  ${name.padEnd(8)} ${command}`);
}
console.log(
  '\nReminders work through MCP for every harness (notifications + tool-result\n' +
    'reminders). For harnesses without MCP, the runner drives their CLI.'
);
