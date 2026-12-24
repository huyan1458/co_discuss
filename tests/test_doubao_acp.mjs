import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { classify_doubao_permission, doubao } from '../runner/adapters/doubao.mjs';

/** Fake ACP v1 server script driven by a JSON plan of permission requests passed via env. */
const FAKE_ACP_SERVER = `
const readline = require('node:readline');
const plan = JSON.parse(process.env.FAKE_ACP_PLAN || '[]');
const resumeMode = process.env.FAKE_ACP_RESUME_MODE || 'ok';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let step = 0;
let promptRpcId = null;
let activeSessionId = 'sess-doubao-new';
const outcomes = [];

function nextStep() {
  if (step >= plan.length) {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(outcomes) } } } });
    send({ jsonrpc: '2.0', id: promptRpcId, result: { stopReason: 'end_turn' } });
    return;
  }
  const item = plan[step++];
  const reqId = 100 + step;
  const delay = item.delay_ms || 0;
  setTimeout(() => {
    send({
      jsonrpc: '2.0',
      id: reqId,
      method: 'session/request_permission',
      params: {
        sessionId: activeSessionId,
        toolCall: item.toolCall,
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    });
  }, delay);
}

rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'doubao', version: '2.40.2' }, agentCapabilities: {} } });
  } else if (msg.method === 'session/resume') {
    if (resumeMode === 'fail') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'session/resume unsupported' } });
    } else {
      activeSessionId = msg.params.sessionId;
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: activeSessionId } });
    }
  } else if (msg.method === 'session/new') {
    activeSessionId = 'sess-doubao-new';
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: activeSessionId } });
  } else if (msg.method === 'session/prompt') {
    promptRpcId = msg.id;
    nextStep();
  } else if (msg.id >= 101 && msg.result) {
    outcomes.push({ id: msg.id, outcome: msg.result.outcome });
    nextStep();
  }
});
`;

function createWorkspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'doubao-acp-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const outside = join(root, 'outside');
  const serviceHome = join(root, 'custom-service');
  const apiKeysDir = join(serviceHome, 'api-keys');
  const draft = join(serviceHome, 'drafts', 'member');
  const knowledge = join(root, 'skills', 'knowledge');
  const skills = join(root, 'skills');
  const readonlyExtra = join(root, 'extra-ro');
  const writableExtra = join(root, 'extra-rw');
  const runtimeDir = join(serviceHome, 'runtime', 'member');
  const taskDir = join(serviceHome, 'tasks');
  for (const dir of [project, outside, apiKeysDir, draft, knowledge, skills, readonlyExtra, writableExtra, runtimeDir, taskDir]) {
    mkdirSync(dir, { recursive: true });
  }
  const scriptPath = join(root, 'fake-acp.cjs');
  writeFileSync(scriptPath, FAKE_ACP_SERVER);
  const accessPath = join(runtimeDir, 'm.access.json');
  writeFileSync(accessPath, JSON.stringify({ room: 'r1' }));
  return { root, project, outside, serviceHome, apiKeysDir, draft, knowledge, skills, readonlyExtra, writableExtra, runtimeDir, taskDir, scriptPath, accessPath };
}

async function runFakeAcp(ws, { policy, plan, binding = {}, resumeMode = 'ok', onApproval, maxRunMs = 10_000, approvalTimeoutMs = 120_000 }) {
  const notes = [];
  const bindings = [];
  const failures = [];
  const approvals = [];
  const spawnedArgs = [];
  let delivery = null;
  let resolveDone;
  const done = new Promise(r => { resolveDone = r; });

  const task = {
    id: 'exec-1',
    prompt: 'test prompt',
    policy,
    api_context: { home: ws.serviceHome },
    directory: ws.taskDir,
    draft_directory: ws.draft,
    knowledge_directory: ws.knowledge,
    member_directory: ws.runtimeDir,
    skill_directories: [ws.skills],
    extra_directories: [
      { path: ws.readonlyExtra, access: 'read' },
      { path: ws.writableExtra, access: 'write' },
    ],
    access_path: ws.accessPath,
    user_home: ws.root,
    max_run_ms: maxRunMs,
    approval_timeout_ms: approvalTimeoutMs,
    env: { ...process.env, FAKE_ACP_PLAN: JSON.stringify(plan), FAKE_ACP_RESUME_MODE: resumeMode },
    on_note: text => notes.push(text),
    on_binding: sid => bindings.push(sid),
    on_failure: (msg, info) => failures.push({ msg, info }),
    on_approval(event) {
      approvals.push(event);
      onApproval?.(event, delivery);
    },
    on_exit: () => resolveDone(),
  };
  const spawnFake = (_exe, args, opts) => {
    spawnedArgs.push(args);
    return spawn(process.execPath, [ws.scriptPath], opts);
  };
  delivery = await doubao.deliver(
    { executable: 'doubao', cwd: ws.project, model: '9', effort: 'medium' },
    binding,
    task,
    spawnFake,
  );
  await done;
  const lastJson = notes.findLast(text => text.startsWith('['));
  return {
    delivery,
    bindings,
    notes,
    outcomes: lastJson ? JSON.parse(lastJson) : [],
    failures,
    approvals,
    spawnedArgs,
  };
}

test('Doubao ACP read+ask hard-rejects main project write, credentials and empty-target reads; prompts outside write & shell', async t => {
  const ws = createWorkspace(t);
  const longCmd = 'echo ' + 'a'.repeat(16_005);
  const plan = [
    // 1. Write to draft -> auto allow_once (no prompt)
    { toolCall: { title: 'Write', kind: 'edit', rawInput: { file_path: join(ws.draft, 'ans.md') }, locations: [{ path: join(ws.draft, 'ans.md') }] } },
    // 2. Write to read-only main project -> HARD REJECT (no prompt, per Design_权限模型)
    { toolCall: { title: 'Write', kind: 'edit', rawInput: { file_path: join(ws.project, 'app.js') }, locations: [{ path: join(ws.project, 'app.js') }] } },
    // 3. Write to protected skill dir -> hard reject_once (no prompt)
    { toolCall: { title: 'Write', kind: 'edit', rawInput: { file_path: join(ws.skills, 'SKILL.md') }, locations: [{ path: join(ws.skills, 'SKILL.md') }] } },
    // 4. Write to read-only extra dir -> hard reject_once (no prompt)
    { toolCall: { title: 'Write', kind: 'edit', rawInput: { file_path: join(ws.readonlyExtra, 'doc.md') }, locations: [{ path: join(ws.readonlyExtra, 'doc.md') }] } },
    // 5. Write to api_context.home/api-keys -> hard reject_once (no prompt)
    { toolCall: { title: 'Write', kind: 'edit', rawInput: { file_path: join(ws.apiKeysDir, 'k.json') }, locations: [{ path: join(ws.apiKeysDir, 'k.json') }] } },
    // 6. Read main project -> auto allow_once
    { toolCall: { title: 'Read', kind: 'read', rawInput: { file_path: join(ws.project, 'README.md') }, locations: [{ path: join(ws.project, 'README.md') }] } },
    // 7. Read api-keys -> hard reject_once
    { toolCall: { title: 'Read', kind: 'read', rawInput: { file_path: join(ws.apiKeysDir, 'a.json') }, locations: [{ path: join(ws.apiKeysDir, 'a.json') }] } },
    // 8. Read member *-pi-context.json -> hard reject_once
    { toolCall: { title: 'Read', kind: 'read', rawInput: { file_path: join(ws.runtimeDir, '999-pi-context.json') }, locations: [{ path: join(ws.runtimeDir, '999-pi-context.json') }] } },
    // 9. Read with empty target -> fail-closed reject_once
    { toolCall: { title: 'Read', kind: 'read', rawInput: {} } },
    // 10. Allowed codiscuss command -> auto allow_once (no prompt)
    { toolCall: { title: 'Bash', kind: 'execute', rawInput: { command: 'codiscuss room view' } } },
    // 11. Write to non-protected outside file -> ask owner -> allow
    { toolCall: { title: 'Write', kind: 'edit', rawInput: { file_path: join(ws.outside, 'note.txt') }, locations: [{ path: join(ws.outside, 'note.txt') }] } },
    // 12. Arbitrary shell command -> ask owner -> deny
    { toolCall: { title: 'Bash', kind: 'execute', rawInput: { command: 'npm test' } } },
    // 13. Oversized shell command (>16000 chars) -> hard reject_once (no prompt)
    { toolCall: { title: 'Bash', kind: 'execute', rawInput: { command: longCmd } } },
  ];

  const requested = [];
  const result = await runFakeAcp(ws, {
    policy: { grant: 'read', on_exceed: 'ask', workspace: 'local', extra_commands: [] },
    plan,
    onApproval(event, delivery) {
      if (event.kind !== 'approval_requested') return;
      requested.push(event);
      delivery.approve(event.request_id, requested.length === 1 ? 'allow' : 'deny');
    },
  });

  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.spawnedArgs[0].slice(0, 6), ['acp', 'serve', '-C', ws.project, '--permission-mode', 'default']);
  assert.equal(result.delivery.session_id, 'sess-doubao-new');
  assert.deepEqual(result.bindings, ['sess-doubao-new']);
  assert.equal(requested.length, 2);
  assert.ok(requested[0].command.includes('note.txt'));
  assert.equal(requested[1].command, 'npm test');
  assert.deepEqual(
    result.outcomes.map(item => item.outcome.optionId),
    [
      'allow_once', 'reject_once', 'reject_once', 'reject_once', 'reject_once',
      'allow_once', 'reject_once', 'reject_once', 'reject_once',
      'allow_once', 'allow_once', 'reject_once', 'reject_once',
    ],
  );
});

test('classify_doubao_permission read branch blocks denied, service_home, api-keys, credentials and empty targets', t => {
  const ws = createWorkspace(t);
  const rules = {
    cwd: ws.project,
    service_home: ws.serviceHome,
    denied: [ws.runtimeDir, ws.serviceHome],
    access_path: ws.accessPath,
    extra_commands: [],
    user_home: ws.root,
  };
  assert.equal(classify_doubao_permission({ toolCall: { title: 'Read', kind: 'read', rawInput: { file_path: join(ws.apiKeysDir, 'a.json') } } }, rules).action, 'reject');
  assert.equal(classify_doubao_permission({ toolCall: { title: 'Read', kind: 'read', rawInput: { file_path: join(ws.runtimeDir, '999-pi-context.json') } } }, rules).action, 'reject');
  assert.equal(classify_doubao_permission({ toolCall: { title: 'Read', kind: 'read', rawInput: { file_path: join(ws.runtimeDir, '2.access.json') } } }, rules).action, 'reject');
  assert.equal(classify_doubao_permission({ toolCall: { title: 'Read', kind: 'read', rawInput: {} } }, rules).action, 'reject');
  assert.equal(classify_doubao_permission({ toolCall: { title: 'Read', kind: 'read', rawInput: { file_path: join(ws.project, 'ok.txt') } } }, rules).action, 'allow');
});

test('Doubao ACP resumes bound session_id and falls back to session/new when resume fails', async t => {
  const ws = createWorkspace(t);
  const resumed = await runFakeAcp(ws, {
    policy: { grant: 'write', on_exceed: 'ask', workspace: 'local', extra_commands: [] },
    binding: { session_id: 'sess-bound-42' },
    resumeMode: 'ok',
    plan: [],
  });
  assert.deepEqual(resumed.failures, []);
  assert.equal(resumed.delivery.session_id, 'sess-bound-42');
  assert.deepEqual(resumed.bindings, ['sess-bound-42']);

  const fallback = await runFakeAcp(ws, {
    policy: { grant: 'write', on_exceed: 'ask', workspace: 'local', extra_commands: [] },
    binding: { session_id: 'sess-stale-99' },
    resumeMode: 'fail',
    plan: [],
  });
  assert.deepEqual(fallback.failures, []);
  assert.equal(fallback.delivery.session_id, 'sess-doubao-new');
  assert.deepEqual(fallback.bindings, ['sess-doubao-new']);
  assert.ok(fallback.notes.some(text => text.includes('sess-stale-99') && text.includes('新会话')));
});

test('Doubao ACP pauses run timeout during approval and auto-rejects on approval timeout', async t => {
  const ws = createWorkspace(t);
  const plan = [
    { toolCall: { title: 'Bash', kind: 'execute', rawInput: { command: 'git status' } } },
    { toolCall: { title: 'Write', kind: 'edit', rawInput: { file_path: join(ws.outside, 'b.txt') }, locations: [{ path: join(ws.outside, 'b.txt') }] } },
  ];

  // Run timeout is 300ms, but two approval waits (~180ms each = 360ms > 300ms) pause the run timer so the turn completes.
  const result = await runFakeAcp(ws, {
    policy: { grant: 'read', on_exceed: 'ask', workspace: 'local', extra_commands: [] },
    plan,
    maxRunMs: 300,
    approvalTimeoutMs: 180,
    onApproval() { /* Intentionally do not answer to trigger timeout auto-reject. */ },
  });

  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.outcomes.map(item => item.outcome.optionId), ['reject_once', 'reject_once']);
  const resolved = result.approvals.filter(ev => ev.kind === 'approval_resolved');
  assert.deepEqual(resolved.map(ev => ev.status), ['expired', 'expired']);
});

test('Doubao protects existing and absent instructions in both writable roots before asking', async t => {
  const ws = createWorkspace(t);
  const paths = [ws.project, ws.writableExtra].flatMap(root => {
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(join(root, '.claude/settings.local.json'), '{}');
    return ['.claude/settings.local.json', '.agents/hooks.json', '.dsh/skills/new/SKILL.md',
      '.agents/rules/new.md', '.agents/hooks.json.bak'].map(name => join(root, name));
  });
  const plan = paths.map(file_path => ({ toolCall: { title: 'Write', kind: 'edit', rawInput: { file_path } } }));
  const result = await runFakeAcp(ws, { policy: { grant: 'write', on_exceed: 'ask', workspace: 'local' }, plan });
  assert.deepEqual(result.failures, []);
  assert.equal(result.approvals.length, 0);
  assert.deepEqual(result.outcomes.map(item => item.outcome.optionId),
    paths.map(path => path.endsWith('.bak') ? 'allow_once' : 'reject_once'));
});

test('Doubao ACP write+deny auto-allows project write and rejects shell without prompting', async t => {
  const ws = createWorkspace(t);
  const plan = [
    { toolCall: { title: 'Write', kind: 'edit', rawInput: { file_path: join(ws.project, 'ok.js') }, locations: [{ path: join(ws.project, 'ok.js') }] } },
    { toolCall: { title: 'Bash', kind: 'execute', rawInput: { command: 'rm -rf tmp' } } },
  ];
  const result = await runFakeAcp(ws, {
    policy: { grant: 'write', on_exceed: 'deny', workspace: 'local', extra_commands: [] },
    plan,
  });
  assert.deepEqual(result.failures, []);
  assert.equal(result.approvals.length, 0);
  assert.deepEqual(result.outcomes.map(item => item.outcome.optionId), ['allow_once', 'reject_once']);
});
