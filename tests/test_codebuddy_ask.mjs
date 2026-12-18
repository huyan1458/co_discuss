import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { codebuddy, codebuddy_permission_gate, codebuddy_rule_path } from '../runner/adapters/codebuddy.mjs';
import { ask_decide, blocked_read_command } from '../runner/adapters/codebuddy_ask_hook.mjs';
import { deliver_task, launch_policy } from '../runner/adapters/index.mjs';

function fake_child(children) {
  const messages = [];
  const child = {
    exitCode: null,
    stdin: { destroyed: false, writableEnded: false, write(line) { messages.push(JSON.parse(line)); return true; } },
    once() {},
  };
  children.push({ child, messages });
  return { child, messages };
}

test('CodeBuddy ask hook refuses bypassing read-only commands and lets room commands and other commands fall through', () => {
  assert.equal(ask_decide({ tool_name: 'Bash', tool_input: { command: 'codiscuss message post --body-file draft/a.md' } }).code, 0);
  assert.equal(ask_decide({ tool_name: 'PowerShell', tool_input: { command: "Get-Content 'C:/outside/secret.txt'" } }).code, 2);
  assert.equal(ask_decide({ tool_name: 'PowerShell', tool_input: { command: "(Get-Content 'C:/outside/secret.txt')" } }).code, 2);
  assert.equal(ask_decide({ tool_name: 'PowerShell', tool_input: { command: "$(Get-Content 'C:/outside/secret.txt')" } }).code, 2);
  assert.equal(ask_decide({ tool_name: 'PowerShell', tool_input: { command: "@(Get-Content 'C:/outside/secret.txt')" } }).code, 2);
  assert.equal(ask_decide({ tool_name: 'PowerShell', tool_input: { command: "type 'C:/outside/secret.txt'" } }).code, 2);
  assert.equal(ask_decide({ tool_name: 'PowerShell', tool_input: { command: 'dir C:/outside' } }).code, 2);
  assert.equal(blocked_read_command('Get-ChildItem -Recurse C:/outside'), 'get-childitem');
  assert.equal(blocked_read_command('Get-Variable SECRET'), 'get-variable');
  assert.equal(blocked_read_command('gv SECRET'), 'gv');
  assert.equal(blocked_read_command('[IO.File]::ReadAllText(\'C:/outside/secret.txt\')'), 'io.file');
  assert.equal(blocked_read_command('[System.IO.File]::ReadAllBytes(\'C:/outside/secret.txt\')'), 'io.file');
  assert.equal(blocked_read_command('echo $env:CODISCUSS_ACCESS_FILE'), '$env:');
  assert.match(ask_decide({ tool_name: 'PowerShell', tool_input: { command: 'echo $(Get-Content C:/outside/secret.txt)' } }).message, /内置只读命令|built-in read-only/);
  assert.equal(blocked_read_command('echo PROBE'), '');
  assert.equal(ask_decide({ tool_name: 'PowerShell', tool_input: { command: "node -e \"console.log('hi')\"" } }).code, 0);
  assert.equal(ask_decide({ tool_name: 'Read', tool_input: { file_path: 'C:/x' } }).code, 0);
});

test('CodeBuddy ask gate hard-denies oversized shell commands immediately and truncates other inputs by code point', () => {
  const children = [];
  const events = [], waits = [];
  const { child } = fake_child(children);
  const gate = codebuddy_permission_gate(child, { ask: true, approval_timeout_ms: 500,
    on_approval: event => events.push(event), on_wait: value => waits.push(value) });
  const hugeShell = { subtype: 'can_use_tool', tool_name: 'PowerShell', tool_use_id: 'tool-long',
    input: { command: `echo ${'x'.repeat(16_010)}`, description: 'too long' } };
  assert.equal(gate.record({ type: 'control_request', request_id: 'perm_long', request: hugeShell }), true);
  assert.equal(children[0].messages.length, 1);
  assert.equal(children[0].messages[0].response.response.allowed, false);
  assert.match(children[0].messages[0].response.response.reason, /命令过长|Command too long/);
  assert.deepEqual(events, []);
  assert.deepEqual(waits, []);
  assert.equal(gate.approve('perm_long', 'allow'), false);

  // A shell command over 16,000 UTF-16 units but within 16,000 code points is still askable.
  const emojiShell = { subtype: 'can_use_tool', tool_name: 'PowerShell', tool_use_id: 'tool-emoji',
    input: { command: `echo ${'😀'.repeat(8_000)}` } };
  assert.ok(JSON.stringify(emojiShell.input).length > 16_000);
  assert.ok([...JSON.stringify(emojiShell.input)].length <= 16_000);
  gate.record({ type: 'control_request', request_id: 'perm_emoji', request: emojiShell });
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'approval_requested');
  assert.equal(gate.approve('perm_emoji', 'deny'), true);
  assert.equal(children[0].messages.at(-1).response.response.allowed, false);

  gate.record({ type: 'control_request', request_id: 'perm_truncate', request: {
    subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'tool-write',
    input: { file_path: 'draft/a.txt', content: '😀'.repeat(16_010) },
  } });
  const truncated = events.at(-1);
  assert.equal(truncated.kind, 'approval_requested');
  assert.equal([...truncated.command].length, 16_000);
  assert.ok(truncated.command.endsWith('…'));
  assert.equal(truncated.command.isWellFormed(), true);
  assert.equal(gate.approve(truncated.request_id, 'allow'), true);
});

test('CodeBuddy permissions guard ask to member runs and protect credentials, global skills and protected workspaces', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codebuddy-permissions-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project'); mkdirSync(project, { recursive: true });
  const member = join(root, 'member'); mkdirSync(member, { recursive: true });
  const draft = join(root, 'draft'); mkdirSync(draft, { recursive: true });
  const global_agents = join(root, 'home', '.agents', 'skills'); mkdirSync(global_agents, { recursive: true });
  const global_buddy = join(root, 'home', '.codebuddy', 'skills'); mkdirSync(global_buddy, { recursive: true });
  const workspace_agents = join(root, 'workspace', '.agents'); mkdirSync(workspace_agents, { recursive: true });
  const access_path = join(member, 'access.json');
  writeFileSync(access_path, '{}');
  const base_task = {
    scene: 'member', id: 'free-1', directory: join(root, 'runtime'), member_directory: member, draft_directory: draft,
    access_path, user_home: join(root, 'home'), protected_workspace_paths: [workspace_agents],
    extra_directories: [], skill_directories: [], attachment_directories: [],
  };
  const config = { adapter: 'codebuddy', project_access: 'read', ask_on_exceed: true, cwd: project, executable: process.execPath };
  const policy = { ...launch_policy('member', { project_access: 'read' }), on_exceed: 'ask' };
  const ask = codebuddy.permissions(config, { ...base_task, on_approval() {} }, policy);
  const settings = ask.args[ask.args.indexOf('--settings') + 1];
  assert.ok(settings.includes('codebuddy_ask_hook.mjs'));
  assert.ok(settings.includes('codebuddy_edit_hook.mjs'));
  const denied = ask.args.slice(ask.args.indexOf('--disallowedTools') + 1);
  assert.ok(denied.includes(`Read(${codebuddy_rule_path(access_path)})`));
  for (const directory of [global_agents, global_buddy, workspace_agents, project]) {
    assert.ok(denied.includes(`Edit(${codebuddy_rule_path(directory)}/**)`), `protect ${directory}`);
  }
  // Non-ask default mode keeps the legacy hooks but still protects credentials/files that exist on disk.
  const policy_deny = launch_policy('member', { project_access: 'read' });
  const plain = codebuddy.permissions(config, base_task, policy_deny);
  assert.ok(plain.args[plain.args.indexOf('--settings') + 1].includes('claude_lockdown_hook.mjs'));
  const plain_denied = plain.args.slice(plain.args.indexOf('--disallowedTools') + 1);
  assert.ok(plain_denied.includes(`Read(${codebuddy_rule_path(access_path)})`));
  assert.ok(plain_denied.includes(`Edit(${codebuddy_rule_path(workspace_agents)}/**)`));
  // Isolated, borrowed or chat tasks never switch to the ask settings.
  for (const [name, task_patch, policy_patch] of [
    ['service', {}, { workspace: 'isolated' }],
    ['draft', {}, { workspace: 'draft' }],
    ['chat', { chat: true }, {}],
    ['no-callback', { on_approval: undefined }, {}],
  ]) {
    const policy_isolated = { ...policy, ...policy_patch };
    const args = codebuddy.permissions(config, { ...base_task, on_approval() {}, ...task_patch }, policy_isolated).args;
    const used = args[args.indexOf('--settings') + 1];
    assert.ok(used.includes('claude_lockdown_hook.mjs'), name);
    assert.ok(!used.includes('codebuddy_ask_hook.mjs'), name);
  }
});

test('CodeBuddy ask gate holds can_use_tool, reports approval and sends CodeBuddy-shaped allow and deny responses', () => {
  const children = [];
  const events = [], waits = [];
  const { child } = fake_child(children);
  const gate = codebuddy_permission_gate(child, {
    ask: true, approval_timeout_ms: 500,
    on_approval: event => events.push(event), on_wait: value => waits.push(value),
  });
  const request = { subtype: 'can_use_tool', tool_name: 'PowerShell', tool_use_id: 'tool-1', input: { command: 'node -e "x"', description: 'run' } };
  assert.equal(gate.record({ type: 'control_request', request_id: 'perm_1', request }), true);
  assert.equal(children[0].messages.length, 0);
  assert.deepEqual(waits, [true]);
  assert.deepEqual(events[0], { kind: 'approval_requested', request_id: 'perm_1', tool: 'PowerShell',
    command: JSON.stringify(request.input), expires_at: events[0].expires_at });
  assert.ok(events[0].expires_at >= Date.now() + 450 && events[0].expires_at <= Date.now() + 600);
  assert.equal(gate.approve('missing', 'allow'), false);
  assert.equal(gate.approve('perm_1', { behavior: 'allow' }), false);
  assert.equal(gate.approve('perm_1', 'allow'), true);
  assert.equal(children[0].messages.length, 1);
  assert.deepEqual(children[0].messages[0], { type: 'control_response', response: { subtype: 'success', request_id: 'perm_1',
    response: { allowed: true, tool_use_id: 'tool-1', updatedInput: request.input } } });
  assert.deepEqual(events.at(-1), { kind: 'approval_resolved', request_id: 'perm_1', status: 'allowed' });
  assert.deepEqual(waits, [true, false]);
  assert.equal(gate.approve('perm_1', 'deny'), false);

  gate.record({ type: 'control_request', request_id: 'perm_1', request });
  assert.equal(children[0].messages.length, 1, 'duplicate request ids are ignored');
  gate.record({ type: 'control_request', request_id: 'perm_2', request });
  assert.equal(gate.approve('perm_2', 'deny'), true);
  assert.equal(children[0].messages.at(-1).response.response.allowed, false);
  assert.equal(children[0].messages.at(-1).response.response.tool_use_id, 'tool-1');
  assert.match(children[0].messages.at(-1).response.response.reason, /^Error: Permission to use PowerShell has been denied\. 房主拒绝/);
  assert.deepEqual(events.at(-1), { kind: 'approval_resolved', request_id: 'perm_2', status: 'denied' });
});

test('CodeBuddy ask gate denies at the approval timeout and closes pending requests on close', async () => {
  const children = [];
  const events = [];
  const { child } = fake_child(children);
  const gate = codebuddy_permission_gate(child, { ask: true, approval_timeout_ms: 30,
    on_approval: event => events.push(event) });
  const request = { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tool-2', input: { command: 'echo hacked' } };
  gate.record({ type: 'control_request', request_id: 'perm_timeout', request });
  assert.equal(children[0].messages.length, 0);
  await delay(80);
  assert.equal(children[0].messages.length, 1);
  assert.equal(children[0].messages[0].response.response.allowed, false);
  assert.match(children[0].messages[0].response.response.reason, /审批超时/);
  assert.deepEqual(events.at(-1), { kind: 'approval_resolved', request_id: 'perm_timeout', status: 'expired' });
  assert.equal(gate.approve('perm_timeout', 'allow'), false);

  gate.record({ type: 'control_request', request_id: 'perm_closed', request });
  gate.close();
  assert.deepEqual(events.at(-1), { kind: 'approval_resolved', request_id: 'perm_closed', status: 'closed' });
});

function codebuddy_child_source(session, request, response_path) {
  return `const fs=require('node:fs');const readline=require('node:readline');
const session=${JSON.stringify(session)};const request=${JSON.stringify(request)};let first=true;
const rl=readline.createInterface({input:process.stdin});
rl.on('line',line=>{
  let msg; try { msg=JSON.parse(line); } catch { return; }
  if (msg.type==='user') {
    if (!first) return; first=false;
    process.stdout.write(JSON.stringify({type:'system',subtype:'init',session_id:session})+'\\n');
    process.stdout.write(JSON.stringify({type:'assistant',session_id:session,message:{content:[{type:'tool_use',id:request.request.tool_use_id,name:request.request.tool_name,input:request.request.input}]}})+'\\n');
    process.stdout.write(JSON.stringify(request)+'\\n');
    return;
  }
  if (msg.type==='control_response') {
    fs.writeFileSync(${JSON.stringify(response_path)},line);
    const response=msg.response.response;
    process.stdout.write(JSON.stringify({type:'user',session_id:session,message:{content:[{type:'tool_result',tool_use_id:request.request.tool_use_id,is_error:!response.allowed,content:[{type:'text',text:response.allowed?'Stdout: ok':response.reason}]}]}})+'\\n');
    process.stdout.write(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'done',session_id:session,permission_denials:[]})+'\\n');
    rl.close();
  }
});
rl.on('close',()=>process.exit(0));`;
}

async function ask_delivery(t, { project_access = 'write', decision = 'allow', env_patch = {}, on_request } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'codebuddy-ask-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'draft'), { recursive: true });
  mkdirSync(join(cwd, 'member'), { recursive: true });
  const access_path = join(cwd, 'access.json');
  writeFileSync(access_path, '{}');
  const response_path = join(cwd, 'permission-response.json');
  const events = [], notes = [], denials = [];
  const { promise, resolve: settle } = Promise.withResolvers();
  let capture = null;
  let approval_event;
  const approval_seen = new Promise(resolve => { approval_event = resolve; });
  const request = { type: 'control_request', request_id: `perm_${Date.now()}_1`, request: { subtype: 'can_use_tool',
    tool_name: 'PowerShell', tool_use_id: 'chatcmpl-tool-ask', input: { command: "node -e \"console.log('ASK-TEST')\"", description: 'run test command' } } };
  const profile = { adapter: 'codebuddy', project_access, ask_on_exceed: true, executable: process.execPath, cwd };
  const task = { id: 'free-9001', scene: 'member', directory: cwd, draft_directory: join(cwd, 'draft'),
    member_directory: join(cwd, 'member'), access_path, prompt: 'run the command', extra_directories: [],
    on_note: note => notes.push(note), on_activity() {}, on_denials: list => denials.push(...list),
    on_binding() {}, on_output() {}, on_process() {},
    on_approval: event => { events.push(event); if (event.kind === 'approval_requested') approval_event(event); },
    on_failure: (error, details) => settle({ error, ...details }), on_exit: () => settle({ success: true }) };
  const prior = process.env.CODISCUSS_CLI_MAX_MS;
  if (env_patch.CODISCUSS_CLI_MAX_MS !== undefined) process.env.CODISCUSS_CLI_MAX_MS = env_patch.CODISCUSS_CLI_MAX_MS;
  t.after(() => {
    if (prior === undefined) delete process.env.CODISCUSS_CLI_MAX_MS;
    else process.env.CODISCUSS_CLI_MAX_MS = prior;
  });
  const delivered = await deliver_task(profile, {}, task, (file, args, options) => {
    capture = { args, options };
    const session = args[args.indexOf('--session-id') + 1];
    return spawn(process.execPath, ['-e', codebuddy_child_source(session, request, response_path)], options);
  });
  const event = await approval_seen;
  if (on_request) await on_request(event);
  const response = await delivered.approve(event.request_id, decision);
  const outcome = await promise;
  return { event, response, outcome, delivered, capture, events, notes, denials,
    reply: JSON.parse(readFileSync(response_path, 'utf8')), request };
}

test('CodeBuddy ask delivery returns approve, translates decisions and switches settings and read-tier project denial', async t => {
  const allow = await ask_delivery(t, { decision: 'allow', project_access: 'write' });
  assert.equal(allow.outcome.success, true);
  assert.equal(typeof allow.delivered.approve, 'function');
  assert.equal(allow.response, true);
  assert.deepEqual(allow.reply.response.response, { allowed: true, tool_use_id: 'chatcmpl-tool-ask',
    updatedInput: allow.request.request.input });
  assert.deepEqual(allow.events[0], { kind: 'approval_requested', request_id: allow.request.request_id,
    tool: 'PowerShell', command: JSON.stringify(allow.request.request.input), expires_at: allow.events[0].expires_at });
  assert.ok(allow.events[0].expires_at > Date.now() + 60_000);
  assert.deepEqual(allow.events.at(-1), { kind: 'approval_resolved', request_id: allow.request.request_id, status: 'allowed' });
  const args = allow.capture.args;
  assert.equal(args[args.indexOf('--settings') + 1].includes('codebuddy_ask_hook.mjs'), true);
  assert.equal(args[args.indexOf('--settings') + 1].includes('codebuddy_edit_hook.mjs'), true);
  assert.equal(args[args.indexOf('--settings') + 1].includes('claude_lockdown_hook.mjs'), false);
  const write_denied = args.slice(args.indexOf('--disallowedTools') + 1);
  assert.ok(!write_denied.includes(`Edit(${codebuddy_rule_path(allow.capture.options.cwd)}/**)`));

  const deny = await ask_delivery(t, { decision: 'deny', project_access: 'read' });
  assert.equal(deny.outcome.success, true);
  assert.equal(deny.response, true);
  assert.equal(deny.reply.response.response.allowed, false);
  assert.match(deny.reply.response.response.reason, /^Error: Permission to use PowerShell has been denied\. 房主拒绝/);
  assert.deepEqual(deny.events.at(-1), { kind: 'approval_resolved', request_id: deny.request.request_id, status: 'denied' });
  const read_denied = deny.capture.args.slice(deny.capture.args.indexOf('--disallowedTools') + 1);
  assert.ok(read_denied.includes(`Edit(${codebuddy_rule_path(deny.capture.options.cwd)}/**)`),
    'read + ask directly denies main project edits');
  assert.ok(read_denied.some(rule => rule.startsWith('Write(')));
});

test('CodeBuddy ask wait pauses the CLI total timeout until the owner decides', async t => {
  const slow = await ask_delivery(t, { decision: 'allow', env_patch: { CODISCUSS_CLI_MAX_MS: '600' },
    on_request: async () => { await delay(800); } });
  assert.equal(slow.outcome.success, true);
  assert.equal(slow.outcome.error, undefined);
});
