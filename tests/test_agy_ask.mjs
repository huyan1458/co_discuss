/** Unit tests for Antigravity CLI (`antigravity_cli`) `agy acp` room approval delivery (`on_exceed === 'ask'`). */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const THIS_FILE = fileURLToPath(import.meta.url);

if (process.argv[2] === '--mock-agy-acp') {
  run_mock_agy_acp(process.argv[3] || 'allow');
} else {
  const { test } = await import('node:test');
  const { antigravity_cli, remove_agy_projects, session_usage } = await import('../runner/adapters/antigravity_cli.mjs');
  const { execution_details, launch_policy } = await import('../runner/adapters/index.mjs');
  register_agy_ask_tests(test, { antigravity_cli, remove_agy_projects, session_usage, execution_details, launch_policy });
}

function run_mock_agy_acp(scenario) {
  const send = payload => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
  const result = (id, value) => send({ id, result: value });
  const update = (payload, session_id = 'agy-sess-1') => send({
    method: 'session/update',
    params: { sessionId: session_id, update: payload },
  });

  const waiters = new Map();
  let rpc_seq = 0;
  let prompt_count = 0;
  let recorded_mode = '';
  let recorded_model = '';
  let opened_params = null;

  const ask_permission = params => {
    const id = String(++rpc_seq);
    const promise = new Promise(resolve_reply => waiters.set(id, resolve_reply));
    send({ id, method: 'session/request_permission', params });
    return promise;
  };

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async line => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (!msg.method && Object.hasOwn(msg, 'id')) {
      const waiter = waiters.get(String(msg.id));
      if (waiter) {
        waiters.delete(String(msg.id));
        waiter(msg.result);
      }
      return;
    }

    if (msg.method === 'initialize') {
      result(msg.id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, additionalDirectories: {} } },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.6.0' },
      });
      return;
    }

    if (msg.method === 'session/new' || msg.method === 'session/resume') {
      opened_params = { method: msg.method, params: msg.params };
      result(msg.id, {
        sessionId: msg.params?.sessionId || 'agy-sess-1',
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept-edits' }] },
      });
      return;
    }

    if (msg.method === 'session/set_mode') {
      recorded_mode = msg.params.modeId;
      result(msg.id, {});
      return;
    }

    if (msg.method === 'session/set_model') {
      recorded_model = msg.params.modelId;
      result(msg.id, {});
      return;
    }

    if (msg.method === 'session/prompt') {
      prompt_count += 1;
      const sid = msg.params.sessionId;
      const prompt_text = msg.params?.prompt?.[0]?.text || '';

      if (scenario === 'allow') {
        const cmd = 'node -e "console.log(42)"';
        const reply = await ask_permission({
          sessionId: sid,
          toolCall: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            name: 'run_command',
            kind: 'execute',
            status: 'pending',
            title: cmd,
            rawInput: { CommandLine: cmd, WaitMsBeforeAsync: 5000, toolSummary: 'Run node' },
          },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        });
        const chosen = reply?.outcome?.optionId;
        update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-1',
          name: 'run_command',
          kind: 'execute',
          status: chosen === 'allow' ? 'completed' : 'failed',
          title: cmd,
          rawOutput: chosen === 'allow' ? 'Command exited with code 0.\n\nCommand output:\n42\n' : 'permission check failed',
        }, sid);
        update({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `mode=${recorded_mode} model=${recorded_model} open=${opened_params?.method} choice=${chosen}` },
        }, sid);
        result(msg.id, {
          stopReason: 'end_turn',
          usage: { inputTokens: 120, outputTokens: 30, cachedReadTokens: 80, thoughtTokens: 10, totalTokens: 240 },
        });
        return;
      }

      if (scenario === 'deny-then-continue') {
        if (prompt_count === 1) {
          const cmd = 'rm -rf build';
          const reply = await ask_permission({
            sessionId: sid,
            toolCall: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call-deny-1',
              name: 'run_command',
              kind: 'execute',
              status: 'pending',
              title: cmd,
              rawInput: { CommandLine: cmd },
            },
            options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ],
          });
          update({
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-deny-1',
            name: 'run_command',
            kind: 'execute',
            status: 'failed',
            title: cmd,
            rawOutput: `permission check failed: ${reply?.outcome?.optionId}`,
          }, sid);
          // Match real agy acp 1.6.0: end the first prompt immediately with empty assistant text after a rejected tool!
          result(msg.id, { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 5, cachedReadTokens: 0 } });
          return;
        }
        // Second prompt in the same live ACP session!
        update({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `Continued after denial: ${prompt_text.slice(0, 12)}` },
        }, sid);
        result(msg.id, { stopReason: 'end_turn', usage: { inputTokens: 60, outputTokens: 15, cachedReadTokens: 40 } });
        return;
      }

      if (scenario === 'overlong-command') {
        if (prompt_count === 1) {
          const long_cmd = 'echo ' + 'x'.repeat(16_100);
          const reply = await ask_permission({
            sessionId: sid,
            toolCall: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call-long',
              name: 'run_command',
              kind: 'execute',
              status: 'pending',
              title: long_cmd,
              rawInput: { CommandLine: long_cmd },
            },
            options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ],
          });
          update({
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-long',
            name: 'run_command',
            kind: 'execute',
            status: 'failed',
            title: long_cmd,
            rawOutput: `overlong=${reply?.outcome?.optionId}`,
          }, sid);
          // Match real agy 1.6.0: end the first prompt with NO assistant text after reject_once!
          result(msg.id, { stopReason: 'end_turn' });
          return;
        }
        update({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `overlong-continued:${prompt_text.slice(0, 12)}` },
        }, sid);
        result(msg.id, { stopReason: 'end_turn' });
        return;
      }

      if (scenario === 'protected-credentials') {
        const target_file = prompt_text;
        if (prompt_count === 1) {
          const reply = await ask_permission({
            sessionId: sid,
            toolCall: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call-cred',
              name: 'read_file',
              kind: 'read',
              status: 'pending',
              title: `Read ${target_file}`,
              rawInput: { Path: target_file },
            },
            options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ],
          });
          update({
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-cred',
            name: 'read_file',
            kind: 'read',
            status: 'failed',
            title: `Read ${target_file}`,
            rawOutput: `cred=${reply?.outcome?.optionId}`,
          }, sid);
          result(msg.id, { stopReason: 'end_turn' });
          return;
        }
        update({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `cred-continued:${prompt_text.slice(0, 12)}` },
        }, sid);
        result(msg.id, { stopReason: 'end_turn' });
        return;
      }
    }
  });
}

function make_sandbox() {
  const root = join(fileURLToPath(new URL('../.test-tmp', import.meta.url)));
  mkdirSync(root, { recursive: true });
  const base = mkdtempSync(join(root, 'test-agy-ask-'));
  const dir = name => {
    const p = join(base, name);
    mkdirSync(p, { recursive: true });
    return p;
  };
  const home = dir('home');
  mkdirSync(join(home, '.gemini', 'config', 'skills'), { recursive: true });
  const project = dir('project');
  const runtime = dir('runtime');
  const member_dir = dir('runtime/member');
  const draft = dir('draft');
  const ro_extra = dir('ro-extra');
  const rw_extra = dir('rw-extra');
  const skills = dir('skills');
  const access_path = join(member_dir, 'access.json');
  writeFileSync(access_path, JSON.stringify({ site: 'http://127.0.0.1:8765', room: 'r1', token: 't1' }));
  return {
    base, home, project, runtime, member_dir, draft, ro_extra, rw_extra, skills, access_path,
    cleanup() { rmSync(base, { recursive: true, force: true, maxRetries: 5 }); },
  };
}

function register_agy_ask_tests(test, { antigravity_cli, remove_agy_projects, session_usage, execution_details, launch_policy }) {
  test('permissions enables ACP approval only for non-isolated read/write ask policy with on_approval', t => {
    const box = make_sandbox();
    t.after(() => box.cleanup());
    const base_task = {
      scene: 'member', id: 'free-1', participant: '小蜗', prompt: 'hi',
      directory: box.runtime, member_directory: box.member_dir, access_path: box.access_path,
      draft_directory: box.draft, skill_directories: [box.skills],
      extra_directories: [{ path: box.ro_extra, access: 'read' }, { path: box.rw_extra, access: 'write' }],
      user_home: box.home,
    };

    // Without ask: approval_enabled is false (keeps ordinary agy -p path 100% unchanged)
    const deny_perm = antigravity_cli.permissions(
      { adapter: 'antigravity_cli', project_access: 'write', cwd: box.project, executable: 'agy' },
      { ...base_task, on_approval() {} },
    );
    assert.equal(deny_perm.approval_enabled, false);

    // With ask_on_exceed + on_approval on read and write: approval_enabled is true
    for (const level of ['read', 'write']) {
      const policy = { ...launch_policy('member', { project_access: level }), on_exceed: 'ask', extra_commands: [] };
      const ask_perm = antigravity_cli.permissions(
        { adapter: 'antigravity_cli', project_access: level, ask_on_exceed: true, cwd: box.project, executable: 'agy' },
        { ...base_task, on_approval() {} },
        policy,
      );
      assert.equal(ask_perm.approval_enabled, true);
      assert.equal(ask_perm.level, level);
    }

    // Isolated / lending / full / adopted session_id never enables ACP approval
    const full_policy = { ...launch_policy('member', { project_access: 'full' }), on_exceed: 'ask', extra_commands: [] };
    assert.equal(antigravity_cli.permissions(
      { adapter: 'antigravity_cli', project_access: 'full', cwd: box.project, executable: 'agy' },
      { ...base_task, on_approval() {} },
      full_policy,
    ).approval_enabled, false);

    const lease_policy = { ...launch_policy('lease'), on_exceed: 'ask', extra_commands: [] };
    assert.equal(antigravity_cli.permissions(
      { adapter: 'antigravity_cli', project_access: 'read', cwd: box.project, executable: 'agy' },
      { ...base_task, lending: { service_home: box.home, temp_dir: box.project }, on_approval() {} },
      lease_policy,
    ).approval_enabled, false);

    const adopted_policy = { ...launch_policy('member', { project_access: 'write' }), on_exceed: 'ask', extra_commands: [] };
    assert.equal(antigravity_cli.permissions(
      { adapter: 'antigravity_cli', project_access: 'write', session_id: 'adopted-1', cwd: box.project, executable: 'agy' },
      { ...base_task, on_approval() {} },
      adopted_policy,
    ).approval_enabled, false);
  });

  test('deliver_acp writes relative --cli_dir_name settings, forwards JSON input_text on allow, logs usage/details, and cleans up', async t => {
    const box = make_sandbox();
    t.after(() => box.cleanup());

    const approvals = [];
    const notes = [];
    let exited = false;
    let failed = '';
    let bound_session = '';
    let spawned_argv = null;

    const config = {
      adapter: 'antigravity_cli',
      executable: process.execPath,
      project_access: 'read',
      ask_on_exceed: true,
      model: 'gemini-4-hydrogen-low',
      cwd: box.project,
    };
    const policy = { ...launch_policy('member', { project_access: 'read' }), on_exceed: 'ask', extra_commands: [] };
    const exit_done = new Promise(resolve_done => {
      const task = {
        scene: 'member', id: 'free-101', participant: '小蜗', prompt: 'run command',
        directory: box.runtime, member_directory: box.member_dir, access_path: box.access_path,
        draft_directory: box.draft, skill_directories: [box.skills],
        extra_directories: [{ path: box.ro_extra, access: 'read' }, { path: box.rw_extra, access: 'write' }],
        translate_permissions: () => antigravity_cli.permissions(config, { ...task, user_home: box.home }, policy),
        on_process() {},
        on_binding: id => { bound_session = id; },
        on_output: (path, chunk) => writeFileSync(path, chunk, { flag: 'a' }),
        on_note: text => notes.push(text),
        on_approval: ev => {
          approvals.push(ev);
          if (ev.kind === 'approval_requested') {
            setTimeout(() => delivery.approve(ev.request_id, 'allow'), 20);
          }
        },
        on_failure: reason => { failed = reason; resolve_done(); },
        on_exit: () => { exited = true; resolve_done(); },
      };

      var delivery_promise = antigravity_cli.deliver(config, {}, task, (cmd, args, opts) => {
        spawned_argv = args;
        return spawn(cmd, [THIS_FILE, '--mock-agy-acp', 'allow', ...args], opts);
      }, box.home);
      delivery_promise.then(res => { delivery = res; });
    });
    let delivery;
    await exit_done;

    assert.equal(failed, '');
    assert.equal(exited, true);
    assert.equal(bound_session, 'agy-sess-1');
    assert.equal(delivery.session_id, 'agy-sess-1');
    assert.equal(typeof delivery.approve, 'function');

    // Verify relative --cli_dir_name was passed and contains exact read-only + ask deny/allow grants
    const cli_flag = spawned_argv.find(a => a.startsWith('--cli_dir_name='));
    assert.ok(cli_flag, 'must pass relative --cli_dir_name');
    const rel_name = cli_flag.slice('--cli_dir_name='.length);
    assert.ok(!rel_name.includes('/') && !rel_name.includes('\\'), 'cli_dir_name must be a relative subdirectory name');
    const settings_file = join(box.home, '.gemini', 'antigravity-cli', rel_name, 'settings.json');
    assert.equal(existsSync(settings_file), true);
    const saved_settings = JSON.parse(readFileSync(settings_file, 'utf8'));
    const norm = p => p.replaceAll('\\', '/');
    assert.ok(saved_settings.permissions.allow.includes(`write_file(${norm(box.draft)})`));
    assert.ok(saved_settings.permissions.allow.includes(`write_file(${norm(box.rw_extra)})`));
    assert.ok(saved_settings.permissions.deny.includes(`write_file(${norm(box.project)})`), 'read-only + ask must keep main project in deny');
    assert.ok(saved_settings.permissions.deny.includes(`write_file(${norm(box.ro_extra)})`), 'read-only extra dir must stay in deny');

    // Verify approval payload carries serialized raw tool input JSON and resolves to 'allowed'
    assert.equal(approvals.length, 2);
    assert.equal(approvals[0].kind, 'approval_requested');
    assert.equal(approvals[0].tool, 'run_command');
    assert.deepEqual(JSON.parse(approvals[0].command), {
      CommandLine: 'node -e "console.log(42)"',
      WaitMsBeforeAsync: 5000,
      toolSummary: 'Run node',
    });
    assert.equal(approvals[1].kind, 'approval_resolved');
    assert.equal(approvals[1].status, 'allowed');
    assert.match(notes.at(-1), /mode=accept-edits model=gemini-4-hydrogen-low open=session\/new choice=allow/);

    // Verify execution_details and session_usage read the ACP turn log cleanly
    const log_path = join(box.runtime, 'antigravity_cli-free-101.log');
    const details = execution_details('antigravity_cli', readFileSync(log_path, 'utf8'));
    assert.ok(details.entries.some(e => e.kind === 'command' && e.state === 'done'));
    assert.ok(details.entries.some(e => e.kind === 'message'));
    const usage = session_usage('agy-sess-1', { log_path, home: box.home });
    assert.deepEqual(usage?.turn, { input: 120, cache_read: 80, cache_write: 0, output: 30 });

    // Verify remove_agy_projects cleans up both runtime files AND `~/.gemini/antigravity-cli/<cli_dir_name>`
    const cleared = remove_agy_projects(box.runtime, box.home);
    assert.equal(cleared, 1);
    assert.equal(existsSync(settings_file), false);
  });

  test('deliver_acp resumes turn in same live ACP session after reject_once or timeout expiry, and pauses total timeout while waiting', async t => {
    const box = make_sandbox();
    t.after(() => box.cleanup());

    // Set a very short total CLI runtime limit (180ms), while approval waits 260ms before owner denies:
    // if limit_timer were NOT paused during approval wait, the execution would fail with CLI timeout!
    const prev_max = process.env.CODISCUSS_CLI_MAX_MS;
    process.env.CODISCUSS_CLI_MAX_MS = '220';
    t.after(() => {
      if (prev_max === undefined) delete process.env.CODISCUSS_CLI_MAX_MS;
      else process.env.CODISCUSS_CLI_MAX_MS = prev_max;
    });

    const config = {
      adapter: 'antigravity_cli',
      executable: process.execPath,
      project_access: 'write',
      ask_on_exceed: true,
      cwd: box.project,
    };
    const policy = { ...launch_policy('member', { project_access: 'write' }), on_exceed: 'ask', extra_commands: [] };

    // 1) Owner explicitly denies after 260ms (> 220ms CODISCUSS_CLI_MAX_MS) -> timer stayed paused, continuation prompt runs!
    const approvals = [];
    const notes = [];
    let failed = '';
    let delivery;
    await new Promise(resolve_done => {
      const task = {
        scene: 'member', id: 'free-102', participant: '小蜗', prompt: 'try command',
        directory: box.runtime, member_directory: box.member_dir, access_path: box.access_path,
        draft_directory: box.draft, skill_directories: [box.skills], extra_directories: [],
        translate_permissions: () => antigravity_cli.permissions(config, { ...task, user_home: box.home }, policy),
        on_process() {},
        on_binding() {},
        on_output: (path, chunk) => writeFileSync(path, chunk, { flag: 'a' }),
        on_note: text => notes.push(text),
        on_approval: ev => {
          approvals.push(ev);
          if (ev.kind === 'approval_requested') {
            setTimeout(() => delivery.approve(ev.request_id, 'deny'), 260);
          }
        },
        on_failure: reason => { failed = reason; resolve_done(); },
        on_exit: () => resolve_done(),
      };
      antigravity_cli.deliver(config, {}, task, (cmd, args, opts) =>
        spawn(cmd, [THIS_FILE, '--mock-agy-acp', 'deny-then-continue', ...args], opts), box.home)
        .then(res => { delivery = res; });
    });

    assert.equal(failed, '', 'total runtime timer must pause while waiting for owner approval');
    assert.equal(approvals.at(-1)?.status, 'denied');
    assert.match(notes.at(-1) || '', /^Continued after denial:/, 'must send post-denial continuation prompt in same ACP session');

    // 2) Approval timeout expires without owner clicking -> resolves as `expired`, continues and completes turn!
    const exp_approvals = [];
    const exp_notes = [];
    let exp_failed = '';
    await new Promise(resolve_done => {
      const task = {
        scene: 'member', id: 'free-103', participant: '小蜗', prompt: 'try command timeout',
        approval_timeout_ms: 90,
        directory: box.runtime, member_directory: box.member_dir, access_path: box.access_path,
        draft_directory: box.draft, skill_directories: [box.skills], extra_directories: [],
        translate_permissions: () => antigravity_cli.permissions(config, { ...task, user_home: box.home }, policy),
        on_process() {},
        on_binding() {},
        on_output() {},
        on_note: text => exp_notes.push(text),
        on_approval: ev => exp_approvals.push(ev),
        on_failure: reason => { exp_failed = reason; resolve_done(); },
        on_exit: () => resolve_done(),
      };
      void antigravity_cli.deliver(config, { session_id: 'agy-sess-1' }, task, (cmd, args, opts) =>
        spawn(cmd, [THIS_FILE, '--mock-agy-acp', 'deny-then-continue', ...args], opts), box.home);
    });

    assert.equal(exp_failed, '');
    assert.equal(exp_approvals.length, 2);
    assert.equal(exp_approvals[1].status, 'expired');
    assert.match(exp_notes.at(-1) || '', /^Continued after denial:/);

    // 3) Shell command exceeding 16000 chars is auto-denied without surfacing a truncated command to on_approval,
    //    AND sends AGY_POST_DENIAL_PROMPT continuation when agy ends the first prompt with empty text!
    const long_approvals = [];
    const long_notes = [];
    await new Promise(resolve_done => {
      const task = {
        scene: 'member', id: 'free-104', participant: '小蜗', prompt: 'run overlong',
        directory: box.runtime, member_directory: box.member_dir, access_path: box.access_path,
        draft_directory: box.draft, skill_directories: [box.skills], extra_directories: [],
        translate_permissions: () => antigravity_cli.permissions(config, { ...task, user_home: box.home }, policy),
        on_process() {},
        on_binding() {},
        on_output() {},
        on_note: text => long_notes.push(text),
        on_approval: ev => long_approvals.push(ev),
        on_failure: () => resolve_done(),
        on_exit: () => resolve_done(),
      };
      void antigravity_cli.deliver(config, { session_id: 'agy-sess-1' }, task, (cmd, args, opts) =>
        spawn(cmd, [THIS_FILE, '--mock-agy-acp', 'overlong-command', ...args], opts), box.home);
    });
    assert.deepEqual(long_approvals, [], 'overlong shell command must be rejected immediately without asking');
    assert.match(long_notes.at(-1) || '', /^overlong-continued:/, 'must send post-denial continuation after auto-denying overlong command');
  });

  test('deliver_acp protects api_context.home credentials and access_path in settings and hard-denies ACP prompts targeting them', async t => {
    const box = make_sandbox();
    t.after(() => box.cleanup());
    const svc_home = join(box.base, 'custom-service-home');
    const api_keys_dir = join(svc_home, 'api-keys');
    mkdirSync(api_keys_dir, { recursive: true });
    const secret_key_file = join(api_keys_dir, 'openai.json');
    writeFileSync(secret_key_file, '{"key":"secret"}');

    const config = {
      adapter: 'antigravity_cli',
      executable: process.execPath,
      project_access: 'write',
      ask_on_exceed: true,
      cwd: box.project,
    };
    const policy = { ...launch_policy('member', { project_access: 'write' }), on_exceed: 'ask', extra_commands: [] };

    for (const [idx, target_path] of [[1, secret_key_file], [2, box.access_path]]) {
      const approvals = [];
      const notes = [];
      let spawned_argv = null;
      await new Promise(resolve_done => {
        const task = {
          scene: 'member', id: `free-cred-${idx}`, participant: '小蜗', prompt: target_path,
          directory: box.runtime, member_directory: box.member_dir, access_path: box.access_path,
          draft_directory: box.draft, skill_directories: [box.skills], extra_directories: [],
          api_context: { home: svc_home },
          translate_permissions: () => antigravity_cli.permissions(config, { ...task, user_home: box.home }, policy),
          on_process() {},
          on_binding() {},
          on_output() {},
          on_note: text => notes.push(text),
          on_approval: ev => approvals.push(ev),
          on_failure: () => resolve_done(),
          on_exit: () => resolve_done(),
        };
        void antigravity_cli.deliver(config, idx === 1 ? {} : { session_id: 'agy-sess-1' }, task, (cmd, args, opts) => {
          spawned_argv = args;
          return spawn(cmd, [THIS_FILE, '--mock-agy-acp', 'protected-credentials', ...args], opts);
        }, box.home);
      });

      assert.deepEqual(approvals, [], `ACP request targeting ${target_path} must be hard-denied without prompting owner`);
      assert.match(notes.at(-1) || '', /^cred-continued:/, 'must continue turn after hard-denying protected credential target');

      if (idx === 1) {
        const rel_name = spawned_argv.find(a => a.startsWith('--cli_dir_name=')).slice('--cli_dir_name='.length);
        const saved = JSON.parse(readFileSync(join(box.home, '.gemini', 'antigravity-cli', rel_name, 'settings.json'), 'utf8'));
        const norm = p => p.replaceAll('\\', '/');
        assert.ok(saved.permissions.deny.includes(`write_file(${norm(api_keys_dir)})`), 'settings.json must write-deny api_context.home/api-keys');
        assert.ok(saved.permissions.deny.includes(`write_file(${norm(box.access_path)})`), 'settings.json must write-deny task.access_path');
      }
    }
  });
}
