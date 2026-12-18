import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { listen_local } from './local_port.mjs';
import { save_api_key } from '../runner/discussion_api.mjs';
import { api } from '../runner/adapters/api.mjs';
import { APPROVAL_PREFIX, pi_delivery } from '../runner/adapters/api_pi.mjs';
import { confined_call } from '../runner/adapters/api_pi_extension.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
process.env.CODISCUSS_PI_CLI = join(ROOT, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
process.env.NODE_DISABLE_COMPILE_CACHE = '1';
process.env.JITI_FS_CACHE = 'false';

/** Remove a temp directory on Windows after a Pi child exits. */
async function remove_later(dir) {
  for (let attempt = 0; ; attempt++) {
    try { rmSync(dir, { recursive: true, force: true }); break; }
    catch (error) { if (attempt >= 50) throw error; await delay(100); }
  }
}

/** Minimal streaming OpenAI Chat Completions fixture for end-to-end Pi tests. */
async function mock_chat_api(t, respond) {
  const calls = [];
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const call = { path: request.url.split('?')[0], body: text ? JSON.parse(text) : null };
    calls.push(call);
    const reply = await respond(call, calls);
    response.setHeader('Content-Type', 'text/event-stream');
    const choice = reply.choices[0];
    const events = [{ choices: [{ delta: { role: 'assistant', content: choice.message.content ?? '',
      ...(choice.message.tool_calls ? { tool_calls: choice.message.tool_calls.map((item, index) => ({ index, ...item })) } : {}) }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: choice.finish_reason }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }];
    response.end(`${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`);
  });
  await listen_local(server);
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { base_url: `http://127.0.0.1:${server.address().port}/v1`, calls };
}

function tool_reply(name, args = {}) {
  return { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant',
    tool_calls: [{ id: randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] };
}

function text_reply(text) {
  return { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: text } }] };
}

test('api.permissions enables confine.ask only for local room ask tiers and keeps hard denies non-askable', t => {
  const root = mkdtempSync(join(tmpdir(), 'codiscuss-pi-ask-perm-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const service = join(root, '.codiscuss'), project = join(root, 'project'), outside = join(root, 'outside');
  const readonly = join(root, 'readonly'), writable = join(root, 'writable');
  const draft = join(service, 'drafts', 'room', 'member'), member = join(service, 'runtime', 'member');
  const skills = join(service, 'skills'), knowledge = join(skills, 'knowledge');
  for (const dir of [service, project, outside, readonly, writable, draft, member, skills, knowledge]) mkdirSync(dir, { recursive: true });
  const base_task = {
    id: 'free-ask-1', directory: join(service, 'runtime'), member_directory: member,
    access_path: join(member, 'free-ask-1.access.json'),
    api_context: { home: service, cwd: project }, project_root: project, user_home: root,
    draft_directory: draft, knowledge_directory: knowledge, skill_directories: [skills],
    extra_directories: [{ path: readonly, access: 'read' }, { path: writable, access: 'write' }],
    on_approval: () => {},
  };

  for (const project_access of ['read', 'write']) {
    const res = api.permissions({ project_access, ask_on_exceed: true }, base_task);
    assert.equal(res.ask, true, project_access);
    assert.equal(res.native.confine.ask, true, project_access);
  }

  // Disabled for full, non-ask, chat, isolated/service, guest/draft, external, lending, or missing on_approval.
  assert.equal(Boolean(api.permissions({ project_access: 'full', ask_on_exceed: true }, base_task).native.confine.ask), false);
  const non_ask = api.permissions({ project_access: 'read', ask_on_exceed: false }, base_task).native.confine;
  assert.equal(Object.hasOwn(non_ask, 'ask'), false, 'non-ask confine omits ask');
  assert.equal(Object.hasOwn(non_ask, 'read_only_project'), false, 'non-ask confine omits read_only_project');
  assert.equal(Boolean(api.permissions({ project_access: 'read', ask_on_exceed: true }, { ...base_task, chat: true }).native.confine.ask), false);
  assert.equal(Boolean(api.permissions({ project_access: 'read', ask_on_exceed: true }, { ...base_task, scene: 'service_room' }).native.confine.ask), false);
  assert.equal(Boolean(api.permissions({ project_access: 'read', ask_on_exceed: true }, { ...base_task, scene: 'lease' }).native.confine.ask), false);
  assert.equal(Boolean(api.permissions({ project_access: 'read', ask_on_exceed: true }, { ...base_task, api_context: { ...base_task.api_context, external_access: { room: 'r' } } }).native.confine.ask), false);
  assert.equal(Boolean(api.permissions({ project_access: 'read', ask_on_exceed: true }, { ...base_task, lending: { id: 'l1' } }).native.confine.ask), false);
  assert.equal(Boolean(api.permissions({ project_access: 'read', ask_on_exceed: true }, { ...base_task, on_approval: undefined }).native.confine.ask), false);

  // Check askable vs hard-deny classification under read + ask.
  const { confine } = api.permissions({ project_access: 'read', ask_on_exceed: true }, base_task).native;
  const check = (toolName, input) => confined_call({ ...confine, tools: ['web_fetch'] }, { toolName, input }, project);
  assert.equal(check('write', { path: 'a.txt' })?.askable, false, 'writing main project under read+ask is hard-denied');
  assert.equal(check('edit', { path: 'a.txt' })?.askable, false, 'editing main project under read+ask is hard-denied');
  assert.equal(check('write', { path: join(outside, 'a.txt') })?.askable, true, 'writing outside project is askable');
  assert.equal(check('read', { path: join(outside, 'a.txt') })?.askable, true, 'reading outside project is askable');
  assert.equal(check('bash', { command: 'echo hi' })?.askable, true, 'non-codiscuss shell command is askable');

  // Under write + ask, main project is writable directly and outside writes remain askable.
  const { confine: write_confine } = api.permissions({ project_access: 'write', ask_on_exceed: true }, base_task).native;
  assert.equal(Object.hasOwn(write_confine, 'read_only_project'), false);
  assert.equal(confined_call({ ...write_confine, tools: [] }, { toolName: 'write', input: { path: 'a.txt' } }, project), undefined);
  assert.equal(confined_call({ ...write_confine, tools: [] }, { toolName: 'write', input: { path: join(outside, 'a.txt') } }, project)?.askable, true);

  // Hard denies never become askable.
  assert.equal(check('write', { path: join(readonly, 'a.txt') })?.askable, false, 'readonly extra dir is hard-denied');
  assert.equal(check('write', { path: join(skills, 'SKILL.md') })?.askable, false, 'protected skill is hard-denied');
  assert.equal(check('write', { path: join(service, 'api-keys', 'k.json') })?.askable, false, 'service dir is hard-denied');
  assert.equal(check('read', { path: base_task.access_path })?.askable, false, '.access.json is hard-denied');
  assert.equal(check('read', { path: join(service, 'api-keys', 'k.json') })?.askable, false, 'service private file is hard-denied');
  assert.equal(check('unknown_tool', {})?.askable, false, 'unknown tool is hard-denied');
});

test('pi_delivery pauses idle/total timers during approval, rejects oversized shell commands and closes pending on kill', t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] });
  const root = mkdtempSync(join(tmpdir(), 'codiscuss-pi-approval-timers-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const events = [], written = [], failures = [], activities = [];
  let child;
  const spawn_process = () => {
    child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, kill: () => {} });
    child.stdin.on('data', chunk => {
      for (const line of String(chunk).split('\n').filter(Boolean)) written.push(JSON.parse(line));
    });
    return child;
  };
  const delivery = pi_delivery({
    cli: 'pi.js', profile: { model: 'm' }, key: '', binding: {}, service_home: root,
    context_file: '', system_file: '', prompt: 'go', approval_enabled: true, approval_timeout_ms: 120_000,
    task: {
      id: 'free-t1', directory: root,
      on_approval: event => events.push(event),
      on_failure: reason => failures.push(reason),
      on_activity: (...args) => activities.push(args),
    },
    spawn_process,
  });
  assert.equal(typeof delivery.approve, 'function');

  // Oversized shell command (>16000 chars) is rejected immediately without asking owner.
  const huge_cmd = 'echo ' + 'a'.repeat(16_005);
  child.stdout.write(`${JSON.stringify({ type: 'extension_ui_request', id: 'req-huge', method: 'select',
    title: `${APPROVAL_PREFIX}${JSON.stringify({ tool: 'bash', input: { command: huge_cmd } })}`, options: ['allow', 'deny', 'expired'] })}\n`);
  assert.equal(events.length, 0);
  assert.deepEqual(written.at(-1), { type: 'extension_ui_response', id: 'req-huge', value: 'too_long' });

  // Non-shell payload >16000 chars is truncated with ellipsis and still asked.
  child.stdout.write(`${JSON.stringify({ type: 'extension_ui_request', id: 'req-write', method: 'select',
    title: `${APPROVAL_PREFIX}${JSON.stringify({ tool: 'write', input: { path: 'big.txt', content: 'b'.repeat(17_000) } })}`, options: ['allow', 'deny', 'expired'] })}\n`);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'approval_requested');
  assert.equal(events[0].command.length, 16_000);
  assert.ok(events[0].command.endsWith('…'));

  // Advance past 15 min idle while waiting: heartbeat keeps renewing activity and does NOT timeout.
  for (let i = 0; i < 3; i++) t.mock.timers.tick(30_000);
  assert.equal(failures.length, 0);
  assert.ok(activities.some(args => args[3]?.synthetic === true), 'emits synthetic heartbeat while waiting');

  // Approve before 120s timeout: sends extension_ui_response allow and emits approval_resolved allowed.
  assert.equal(delivery.approve('req-write', 'allow'), true);
  assert.deepEqual(written.at(-1), { type: 'extension_ui_response', id: 'req-write', value: 'allow' });
  assert.deepEqual(events.at(-1), { kind: 'approval_resolved', request_id: 'req-write', status: 'allowed' });

  // Second request left pending when process closes emits closed.
  child.stdout.write(`${JSON.stringify({ type: 'extension_ui_request', id: 'req-close', method: 'select',
    title: `${APPROVAL_PREFIX}${JSON.stringify({ tool: 'bash', input: { command: 'echo 1' } })}`, options: ['allow', 'deny', 'expired'] })}\n`);
  child.emit('close', 0);
  assert.deepEqual(events.at(-1), { kind: 'approval_resolved', request_id: 'req-close', status: 'closed' });
});

test('real Pi end-to-end approval: hard-deny main project write in read+ask, allow outside write, deny bash, hard-deny readonly/access, and auto-deny on timeout', { timeout: 30_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'codiscuss-pi-ask-e2e-'));
  t.after(() => remove_later(root));
  const service = join(root, '.codiscuss'), project = join(root, 'project'), outside = join(root, 'outside'), readonly = join(root, 'readonly');
  const draft = join(service, 'drafts', 'room', 'member'), member = join(service, 'runtime', 'member');
  const runtime = join(service, 'runtime');
  for (const dir of [service, project, outside, readonly, draft, member, runtime]) mkdirSync(dir, { recursive: true });
  const access_path = join(member, 'free-e2e.access.json');
  writeFileSync(access_path, JSON.stringify({ token: 'secret-token-do-not-read' }));
  writeFileSync(join(readonly, 'locked.txt'), 'original');

  const steps = [
    () => tool_reply('write', { path: 'main-blocked.txt', content: 'must-not-ask' }),
    () => tool_reply('write', { path: join(outside, 'allowed.txt'), content: 'approved-ok' }),
    () => tool_reply('bash', { command: 'echo should-not-run > denied-cmd.txt' }),
    () => tool_reply('write', { path: join(readonly, 'blocked.txt'), content: 'nope' }),
    () => tool_reply('read', { path: access_path }),
    () => tool_reply('write', { path: join(outside, 'timed-out.txt'), content: 'too-late' }),
    () => text_reply('审批端到端完成'),
  ];
  const mock = await mock_chat_api(t, (_call, calls) => steps[Math.min(calls.length - 1, steps.length - 1)]());
  const key_ref = save_api_key(service, { base_url: mock.base_url, api_key: 'mock-pi-key' }).api_key_ref;
  const profile = {
    adapter: 'api', api_protocol: 'chat', base_url: mock.base_url, model: 'mock-model',
    api_key_ref: key_ref, project_access: 'read', ask_on_exceed: true,
  };

  const approval_events = [];
  let delivery;
  let exit_resolve;
  const exited = new Promise(resolve => { exit_resolve = resolve; });
  const failures = [];

  const task = {
    id: 'free-e2e', participant: 'Pi', directory: runtime, member_directory: member,
    access_path, draft_directory: draft,
    extra_directories: [{ path: readonly, access: 'read' }],
    api_context: { home: service, cwd: project, room: 'room-1', site: 'http://127.0.0.1:1', max_requests: 10 },
    prompt: '请按顺序执行测试工具调用。',
    approval_timeout_ms: 400,
    on_approval: event => {
      approval_events.push(event);
      if (event.kind !== 'approval_requested') return;
      if (event.tool === 'write' && event.command.includes('allowed.txt')) {
        setTimeout(() => delivery.approve(event.request_id, 'allow'), 20);
      } else if (event.tool === 'bash') {
        setTimeout(() => delivery.approve(event.request_id, 'deny'), 20);
      }
      // For timed-out.txt: intentionally do not call approve() so it expires after 400ms.
    },
    on_failure: reason => failures.push(reason),
    on_exit: () => exit_resolve(),
  };

  delivery = await api.deliver(profile, {}, task);
  assert.equal(delivery.status, 'accepted');
  assert.equal(typeof delivery.approve, 'function');
  await exited;

  assert.deepEqual(failures, [], 'turn completes without adapter failure');
  assert.equal(existsSync(join(project, 'main-blocked.txt')), false, 'main project write in read+ask was hard-denied');
  assert.equal(readFileSync(join(outside, 'allowed.txt'), 'utf8'), 'approved-ok', 'allowed outside write succeeded');
  assert.equal(existsSync(join(project, 'denied-cmd.txt')), false, 'denied bash did not run');
  assert.equal(existsSync(join(readonly, 'blocked.txt')), false, 'hard-denied readonly write did not run');
  assert.equal(existsSync(join(outside, 'timed-out.txt')), false, 'timed-out outside write did not run');

  // Exactly 3 approval_requested events: outside/allowed.txt (write), denied bash, outside/timed-out.txt (write).
  // Main project write, readonly dir write and .access.json read must NOT trigger approval_requested.
  const requested = approval_events.filter(event => event.kind === 'approval_requested');
  const resolved = approval_events.filter(event => event.kind === 'approval_resolved');
  assert.equal(requested.length, 3, `expected 3 approval requests, got ${JSON.stringify(requested)}`);
  assert.deepEqual(requested.map(event => event.tool), ['write', 'bash', 'write']);
  assert.deepEqual(resolved.map(event => event.status), ['allowed', 'denied', 'expired']);

  // Tool results fed back to model carry the right reasons and never leak the access token.
  const tool_messages = JSON.stringify(mock.calls.flatMap(call => (call.body?.messages || []).filter(m => m.role === 'tool')));
  assert.ok(tool_messages.includes('项目文件只读'), 'main project hard-deny reason reaches model');
  assert.ok(tool_messages.includes('房主拒绝'), 'denied bash reason reaches model');
  assert.ok(tool_messages.includes('只读或服务受保护目录'), 'readonly hard-deny reason reaches model');
  assert.ok(tool_messages.includes('审批超时'), 'timeout reason reaches model');
  assert.ok(!tool_messages.includes('secret-token-do-not-read'), 'access token never leaked');
});
