import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { claude_args as claude_permissions } from './permission_fixtures.mjs';
import { claude_rule_path, claude_shell_check } from '../runner/adapters/claude.mjs';
import { adapter_of, deliver_task, launch_policy } from '../runner/adapters/index.mjs';

function fixture(t) {
  const root = fileURLToPath(new URL('../.test-tmp/', import.meta.url));
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'claude-lending-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('restricted boundary separates file access, shell, web and startup settings', t => {
  const dir = fixture(t);
  const draft = join(dir, 'draft'), docs = join(dir, 'docs');
  mkdirSync(docs);
  const args = claude_permissions({}, { draft_directory: draft, scene: 'lease', widen: { lender_read_roots: [docs] }, lending: { lender_read_roots: [docs] } });
  const allowed = args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--disallowedTools'));
  const denied = args.slice(args.indexOf('--disallowedTools') + 1);
  assert.ok(args.includes('--safe-mode') && args.includes('--no-session-persistence'));
  assert.ok(allowed.includes('Bash(codiscuss message *)'));
  assert.ok(allowed.includes(`Write(${claude_rule_path(draft)}/**)`));
  assert.ok(denied.includes(`Edit(${claude_rule_path(docs)}/**)`));
  assert.ok(denied.includes('WebFetch') && denied.includes('WebSearch'));
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  for (const name of ['agents-md', 'telemetry', 'privacy', 'plugin-authoring', 'verbs']) {
    assert.equal(settings.enabledPlugins[`cc-plugin-${name}@builtin`], false);
  }
  const hook = settings.hooks.PreToolUse[0].hooks[0];
  assert.equal(hook.onFailure, 'block');
  assert.equal(hook.timeout, 5);
  const policy = launch_policy('lease', { widen: { web: 'on' } });
  policy.ceiling.shell = 'off';
  const other = adapter_of('claude').permissions({}, {}, policy).args;
  assert.ok(other.slice(other.indexOf('--disallowedTools')).includes('PowerShell'));
  assert.ok(other.slice(0, other.indexOf('--disallowedTools')).includes('WebSearch'));
  const ordinary = claude_permissions({ project_access: 'read' }, {}, dir);
  assert.ok(!ordinary.includes('--safe-mode'));
});

test('shell callback requires a positive verdict and denies errors, missing output and timeouts', async t => {
  const dir = fixture(t);
  const input = { tool_name: 'Bash', tool_input: { command: 'codiscuss message list' } };
  assert.deepEqual(await claude_shell_check(input, []), {});
  const denied = async (event, options) => {
    const result = await claude_shell_check(event, [], options);
    assert.equal(result.hookSpecificOutput.permissionDecision, 'deny');
  };
  await denied({ tool_name: 'PowerShell', tool_input: { command: 'Get-Location' } });
  await denied(null);
  const file = join(dir, 'checker.mjs');
  await denied(input, { file });
  for (const code of ['throw new Error("crash")', 'process.exit(0)', 'setTimeout(() => process.stdout.write("allow"), 2000)']) {
    writeFileSync(file, code);
    await denied(input, { file, timeout: 500 });
  }
});

// A local stream peer only. It cannot read the real Claude profile or contact a provider.
const peer = `
  const lines = require('node:readline').createInterface({ input: process.stdin });
  const send = value => console.log(JSON.stringify(value));
  let id;
  lines.on('line', line => {
    const event = JSON.parse(line);
    if (event.type === 'control_request') {
      const hook = event.request.hooks.PreToolUse[0];
      if (hook.matcher !== 'Bash|PowerShell' || hook.timeout !== 30) process.exit(1);
      id = hook.hookCallbackIds[0];
      send({ type: 'control_response', response: { request_id: event.request_id, subtype: 'success' } });
    } else if (event.type === 'user' && id) {
      send({ type: 'control_request', request_id: 'check', request: { subtype: 'hook_callback', callback_id: id,
        input: { tool_name: 'Bash', tool_input: { command: 'echo test' } } } });
    } else if (event.type === 'control_response') {
      const denied = event.response.response.hookSpecificOutput.permissionDecision === 'deny';
      process.exit(denied && event.response.request_id === 'check' ? 0 : 1);
    } else process.exit(1);
  });
`;

test('lending launches a fresh safe-mode session and registers the guard before the prompt', async t => {
  const dir = fixture(t);
  const access_path = join(dir, 'access.json');
  writeFileSync(access_path, '{}');
  let child;
  const task = { id: 1, prompt: 'local', scene: 'lease', lending: {}, directory: dir, draft_directory: dir, access_path,
    on_process() {}, on_output() {}, on_binding() {}, on_failure: assert.fail };
  const launch = (_exe, args, { env }) => {
    assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
    assert.ok(args.includes('--safe-mode') && !args.includes('--resume'));
    assert.ok(!args.includes('bypassPermissions'));
    child = spawn(process.execPath, ['-e', peer], { cwd: dir, env: {}, timeout: 5000, windowsHide: true });
    return child;
  };
  await deliver_task({ adapter: 'claude', project_access: 'full' }, { session_id: 'old' }, task, launch, dir);
  assert.equal(await new Promise(resolve => child.once('close', resolve)), 0);
});

test('a Claude process that closes before guard acknowledgement never gets the prompt or a binding', async t => {
  const dir = fixture(t);
  const access_path = join(dir, 'access.json');
  writeFileSync(access_path, '{}');
  const task = { id: 2, prompt: 'local', scene: 'lease', lending: {}, directory: dir, draft_directory: dir, access_path,
    on_process() {}, on_output() {}, on_binding: assert.fail, on_failure: assert.fail, on_exit: assert.fail };
  const writes = [];
  const launch = () => {
    const child = spawn(process.execPath, ['-e', 'process.stdin.once("data", () => process.exit(1))'],
      { cwd: dir, env: {}, timeout: 5000, windowsHide: true });
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = line => { writes.push(JSON.parse(line).type); return write(line); };
    return child;
  };
  await assert.rejects(deliver_task({ adapter: 'claude' }, {}, task, launch, dir), { delivery_status: 'not_sent' });
  assert.deepEqual(writes, ['control_request']);
});
