/** Unit tests for the pure built-in ACP v1 stdio client (`runner/adapters/acp.mjs`) against a mock stdio ACP server. */
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

const THIS_FILE = fileURLToPath(import.meta.url);

if (process.argv[2] === '--mock-acp-server') {
  run_mock_acp_server(process.argv[3] || 'normal');
} else {
  const { test } = await import('node:test');
  const { AcpClient, AcpError, acp_events } = await import('../runner/adapters/acp.mjs');
  register_acp_tests(test, AcpClient, AcpError, acp_events);
}

/** Minimal stdio JSON-RPC 2.0 ACP v1 mock agent covering normal turns, approvals, questions, steer, cancel, and crashes. */
function run_mock_acp_server(scenario) {
  const send = payload => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
  const result = (id, value) => send({ id, result: value });
  const update = (payload, session_id = 'sess-1') => send({
    method: 'session/update',
    params: { sessionId: session_id, update: payload },
  });

  let active_prompts = [];
  const client_replies = new Map();
  const waiters = new Map();
  let rpc_seq = 100;

  const ask_client = (method, params) => {
    const id = `srv-${++rpc_seq}`;
    const promise = new Promise(resolve_reply => waiters.set(id, resolve_reply));
    send({ id, method, params });
    return { id, promise };
  };

  process.stdout.write('Mock ACP server banner (non-JSON line)\n');

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async line => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (!msg.method && Object.hasOwn(msg, 'id')) {
      client_replies.set(msg.id, msg.result ?? msg.error);
      const waiter = waiters.get(msg.id);
      if (waiter) {
        waiters.delete(msg.id);
        waiter(msg.result);
      }
      return;
    }

    if (msg.method === 'initialize') {
      result(msg.id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: 'mock-acp', version: '1.0.0' },
      });
      return;
    }

    if (msg.method === 'session/new') {
      update({ sessionUpdate: 'usage_update', used: 120, size: 128000 }, 'sess-1');
      update({ sessionUpdate: 'usage_update', used: 999, size: 999 }, 'other-session');
      result(msg.id, {
        sessionId: 'sess-1',
        models: { currentModelId: 'mock-pro', availableModels: [{ modelId: 'mock-pro', name: 'Mock Pro' }] },
        modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }] },
      });
      return;
    }

    if (msg.method === 'session/resume') {
      if (scenario === 'resume-mismatch') {
        result(msg.id, { sessionId: 'wrong-session' });
        return;
      }
      result(msg.id, { modes: { currentModeId: 'default', availableModes: [] } });
      return;
    }

    if (msg.method === 'session/set_mode') {
      update({ sessionUpdate: 'current_mode_update', currentModeId: msg.params.modeId });
      result(msg.id, {});
      return;
    }

    if (msg.method === 'session/cancel') {
      const cancelled_ids = active_prompts.splice(0);
      for (const prompt_id of cancelled_ids) {
        const snapshot = Object.fromEntries(client_replies.entries());
        result(prompt_id, { stopReason: 'cancelled', _cancelledReplies: snapshot });
      }
      if (scenario === 'cancel-pending') {
        setTimeout(() => {
          ask_client('session/request_permission', {
            sessionId: 'sess-1',
            toolCall: { toolCallId: 'late-tool', name: 'run_command' },
            options: [{ optionId: 'opt-allow', name: 'Allow', kind: 'allow_once' }],
          });
        }, 15);
      }
      return;
    }

    if (msg.method === 'session/prompt') {
      active_prompts.push(msg.id);
      const prompt_text = msg.params?.prompt?.[0]?.text || '';

      if (scenario === 'normal') {
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Inspecting files...' } });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking ' } });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'workspace.' } });
        update({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-edit',
          name: 'edit_file',
          kind: 'edit',
          status: 'in_progress',
          args: { Path: 'src/app.js' },
        });
        update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-edit',
          status: 'completed',
          content: [{ type: 'diff', path: 'src/app.js' }],
        });
        update({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-cmd',
          name: 'run_command',
          kind: 'execute',
          status: 'in_progress',
          args: { CommandLine: 'echo ok > notes.txt' },
        });
        update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-cmd',
          status: 'completed',
          rawOutput: 'Command exited with code 0.',
        });
        // Emit final chunk, prompt result, and trailing idle noise in a single write.
        const frames = [
          {
            method: 'session/update',
            params: {
              sessionId: 'sess-1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Final answer for: ${prompt_text}` } },
            },
          },
          { id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 42, outputTokens: 17 } } },
          {
            method: 'session/update',
            params: {
              sessionId: 'sess-1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'IDLE_NOISE_AFTER_TURN' } },
            },
          },
        ];
        active_prompts = active_prompts.filter(id => id !== msg.id);
        process.stdout.write(frames.map(item => `${JSON.stringify({ jsonrpc: '2.0', ...item })}\n`).join(''));
        return;
      }

      if (scenario === 'approval') {
        const perm = ask_client('_antigravity/session/request_permission', {
          sessionId: 'sess-1',
          toolCall: { toolCallId: 'tc-perm', name: 'run_command', kind: 'execute', args: { command: 'npm test' } },
          options: [
            { optionId: 'opt-allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'opt-reject-once', name: 'Reject once', kind: 'reject_once' },
          ],
        });
        const reply = await perm.promise;
        if (!active_prompts.includes(msg.id)) return;
        const outcome = reply?.outcome;
        const summary = outcome?.outcome === 'selected' ? `decision:${outcome.optionId}` : `decision:${outcome?.outcome}`;
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: summary } });
        active_prompts = active_prompts.filter(id => id !== msg.id);
        result(msg.id, { stopReason: 'end_turn' });
        return;
      }

      if (scenario === 'cancel-pending') {
        ask_client('session/request_permission', {
          sessionId: 'sess-1',
          toolCall: { toolCallId: 'tc-hold', name: 'run_command', kind: 'execute', args: { command: 'rm -rf build' } },
          options: [
            { optionId: 'opt-allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'opt-deny', name: 'Deny', kind: 'reject_once' },
          ],
        });
        ask_client('elicitation/create', {
          sessionId: 'sess-1',
          mode: 'form',
          message: 'Pick target environment',
          requestedSchema: {
            type: 'object',
            required: ['env'],
            properties: { env: { type: 'string', enum: ['staging', 'prod'] } },
          },
        });
        return;
      }

      if (scenario === 'steer') {
        if (active_prompts.length === 1) {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working on initial prompt' } });
          return;
        }
        const first_id = active_prompts.shift();
        result(first_id, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 4 } });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Steered with: ${prompt_text}` } });
        active_prompts = active_prompts.filter(id => id !== msg.id);
        result(msg.id, { stopReason: 'end_turn', usage: { inputTokens: 25, outputTokens: 9 } });
        return;
      }

      if (scenario === 'crash-with-pending') {
        ask_client('session/request_permission', {
          sessionId: 'sess-1',
          toolCall: { toolCallId: 'tc-crash', name: 'write_file', kind: 'edit', args: { Path: 'a.txt' } },
          options: [{ optionId: 'opt-allow', name: 'Allow', kind: 'allow_once' }],
        });
        ask_client('elicitation/create', {
          sessionId: 'sess-1',
          mode: 'form',
          message: 'Confirm crash test',
          requestedSchema: {
            type: 'object',
            required: ['confirm'],
            properties: { confirm: { type: 'boolean', title: 'Proceed?' } },
          },
        });
        setTimeout(() => {
          process.stderr.write('fatal: mock transport crash\n');
          process.exit(17);
        }, 35);
        return;
      }

      if (scenario === 'question-validation') {
        const question = ask_client('elicitation/create', {
          sessionId: 'sess-1',
          mode: 'form',
          message: 'Configure deployment',
          requestedSchema: {
            type: 'object',
            title: 'Deploy settings',
            required: ['target', 'features', 'replicas'],
            properties: {
              target: {
                type: 'string',
                title: 'Target cluster',
                oneOf: [{ const: 'eu', title: 'Europe' }, { const: 'us', title: 'US' }],
              },
              features: {
                type: 'array',
                title: 'Enabled features',
                minItems: 1,
                items: { type: 'string', oneOf: [{ const: 'metrics', title: 'Metrics' }, { const: 'audit', title: 'Audit' }] },
              },
              features_other: { type: 'string', title: 'Other feature note' },
              replicas: { type: 'integer', minimum: 1, maximum: 5 },
            },
          },
        });
        const reply = await question.promise;
        if (!active_prompts.includes(msg.id)) return;
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(reply) } });
        active_prompts = active_prompts.filter(id => id !== msg.id);
        result(msg.id, { stopReason: 'end_turn' });
      }
    }
  });
}

/** Register the ACP unit test suite. */
function register_acp_tests(test, AcpClient, AcpError, acp_events) {
  function create_client(scenario, extra = {}) {
    return new AcpClient({
      executable: process.execPath,
      args: [THIS_FILE, '--mock-acp-server', scenario],
      close_timeout_ms: 500,
      ...extra,
    });
  }

  test('normal single turn translates thought, tools, edits, details, and notes without trailing idle noise', async () => {
    const activities = [];
    const notes = [];
    const edits = [];
    const log_lines = [];
    const stdout_lines = [];
    let bound_session = '';

    const client = create_client('normal', {
      log_path: 'acp-test.log',
      on_binding: id => { bound_session = id; },
      on_activity: (phase, tool, call_id) => activities.push({ phase, tool, call_id }),
      on_note: text => notes.push(text),
      on_edits: paths => edits.push(...paths),
      on_output: (_path, chunk) => log_lines.push(chunk.trim()),
      on_stdout_line: line => stdout_lines.push(line.trim()),
    });

    try {
      const opened = await client.open_session({ kind: 'new', cwd: process.cwd() });
      assert.equal(opened.session_id, 'sess-1');
      assert.equal(bound_session, 'sess-1');
      assert.deepEqual(client.tracker.state.usage, { used: 120, size: 128000 });
      assert.ok(stdout_lines.some(line => line.includes('Mock ACP server banner')));

      await client.set_mode('plan');
      assert.equal(client.tracker.state.current_mode_id, 'plan');

      const turn = await client.prompt('hello acp');
      assert.equal(turn.stop_reason, 'end_turn');
      assert.deepEqual(turn.usage, { inputTokens: 42, outputTokens: 17 });
      assert.deepEqual(notes, ['Checking workspace.', 'Final answer for: hello acp']);
      assert.equal(turn.text, 'Final answer for: hello acp');
      assert.ok(!turn.text.includes('IDLE_NOISE_AFTER_TURN'));

      assert.ok(activities.some(item => item.phase === 'thinking'));
      assert.ok(activities.some(item => item.phase === 'writing'));
      assert.ok(activities.some(item => item.phase === 'editing' && item.tool === 'edit_file' && item.call_id === 'tc-edit'));
      assert.ok(activities.some(item => item.phase === 'command' && item.tool === 'run_command' && item.call_id === 'tc-cmd'));
      assert.deepEqual(edits, ['src/app.js', 'notes.txt']);

      const details = log_lines.flatMap(line => acp_events.detail(JSON.parse(line)));
      assert.ok(details.some(item => item.kind === 'thinking' && item.append === 'Inspecting files...'));
      assert.ok(details.some(item => item.id === 'tool-tc-edit' && item.kind === 'edit' && item.state === 'done'));
      assert.ok(details.some(item => item.id === 'tool-tc-cmd' && item.kind === 'command' && item.state === 'done'));
    } finally {
      await client.close();
    }
  });

  test('session/resume verifies matching sessionId and rejects mismatched sessionId', async () => {
    const ok_client = create_client('normal');
    try {
      const resumed = await ok_client.open_session({ kind: 'resume', session_id: 'sess-existing', cwd: process.cwd() });
      assert.equal(resumed.session_id, 'sess-existing');
    } finally {
      await ok_client.close();
    }

    const bad_client = create_client('resume-mismatch');
    try {
      await assert.rejects(
        () => bad_client.open_session({ kind: 'resume', session_id: 'sess-expected', cwd: process.cwd() }),
        error => error instanceof AcpError && error.code === 'protocol_error',
      );
    } finally {
      await bad_client.close();
    }
  });

  test('approvals support allow, deny, and timeout without auto-answering; undeclared and duplicate responses are rejected', async () => {
    // 1. Allow + undeclared rejection + duplicate rejection
    const allow_events = [];
    let allow_client;
    allow_client = create_client('approval', {
      on_approval: event => {
        allow_events.push(event);
        if (event.kind === 'approval_requested') {
          assert.equal(event.tool, 'run_command');
          assert.equal(event.command, 'npm test');
          // Undeclared option must be rejected without closing the pending approval.
          const bad = allow_client.respond_approval(event.request_id, 'allow_forever_undeclared');
          assert.deepEqual({ ok: bad.ok, code: bad.code }, { ok: false, code: 'invalid_request' });

          const accepted = allow_client.respond_approval(event.request_id, 'opt-allow-once');
          assert.equal(accepted.ok, true);
          assert.equal(accepted.status, 'allowed');

          // Duplicate delivery must be rejected.
          const duplicate = allow_client.respond_approval(event.request_id, 'opt-allow-once');
          assert.deepEqual({ ok: duplicate.ok, code: duplicate.code }, { ok: false, code: 'invalid_state' });
          assert.equal(allow_client.approve(event.request_id, 'deny'), false);
        }
      },
    });
    try {
      await allow_client.open_session({ kind: 'new', cwd: process.cwd() });
      const turn = await allow_client.prompt('run tests');
      assert.equal(turn.text, 'decision:opt-allow-once');
      assert.deepEqual(allow_events.map(item => [item.kind, item.status || '']), [
        ['approval_requested', ''],
        ['approval_resolved', 'allowed'],
      ]);
    } finally {
      await allow_client.close();
    }

    // 2. Deny via shorthand bridge
    const deny_events = [];
    let deny_client;
    deny_client = create_client('approval', {
      on_approval: event => {
        deny_events.push(event);
        if (event.kind === 'approval_requested') {
          assert.equal(deny_client.approve(event.request_id, 'deny'), true);
        }
      },
    });
    try {
      await deny_client.open_session({ kind: 'new', cwd: process.cwd() });
      const turn = await deny_client.prompt('run tests');
      assert.equal(turn.text, 'decision:opt-reject-once');
      assert.equal(deny_events.at(-1)?.status, 'denied');
    } finally {
      await deny_client.close();
    }

    // 3. Timeout expires pending approval and delivers declared reject option so the turn finishes
    const timeout_events = [];
    const timeout_client = create_client('approval', {
      approval_timeout_ms: 45,
      on_approval: event => timeout_events.push(event),
    });
    try {
      await timeout_client.open_session({ kind: 'new', cwd: process.cwd() });
      const turn = await timeout_client.prompt('run tests');
      assert.equal(turn.text, 'decision:opt-reject-once');
      assert.deepEqual(timeout_events.map(item => [item.kind, item.status || '']), [
        ['approval_requested', ''],
        ['approval_resolved', 'expired'],
      ]);
      const late = timeout_client.respond_approval(timeout_events[0].request_id, 'opt-allow-once');
      assert.equal(late.code, 'invalid_state');
    } finally {
      await timeout_client.close();
    }
  });

  test('cancelling a turn with pending approval and question closes interactions strictly before turn completion', async () => {
    const timeline = [];
    let pending_approval_id = '';
    let pending_question_id = '';
    let both_ready_resolve;
    const both_ready = new Promise(res => { both_ready_resolve = res; });

    const client = create_client('cancel-pending', {
      on_approval: event => {
        timeline.push(`${event.kind}:${event.status || 'open'}`);
        if (event.kind === 'approval_requested') {
          pending_approval_id = event.request_id;
          if (pending_question_id) both_ready_resolve();
        }
      },
      on_question: event => {
        timeline.push(`${event.kind}:${event.status || 'open'}`);
        if (event.kind === 'question_requested') {
          pending_question_id = event.request_id;
          if (pending_approval_id) both_ready_resolve();
        }
      },
    });

    try {
      await client.open_session({ kind: 'new', cwd: process.cwd() });
      const prompt_promise = client.prompt('dangerous action').then(res => {
        timeline.push(`turn_done:${res.stop_reason}`);
        return res;
      });

      await both_ready;
      client.cancel();
      const turn = await prompt_promise;
      assert.equal(turn.stop_reason, 'cancelled');

      const approval_closed_idx = timeline.indexOf('approval_resolved:closed');
      const question_closed_idx = timeline.indexOf('question_resolved:closed');
      const turn_done_idx = timeline.indexOf('turn_done:cancelled');
      assert.ok(approval_closed_idx > 0);
      assert.ok(question_closed_idx > 0);
      assert.ok(approval_closed_idx < turn_done_idx, `Expected approval close before turn end: ${timeline.join(' -> ')}`);
      assert.ok(question_closed_idx < turn_done_idx, `Expected question close before turn end: ${timeline.join(' -> ')}`);

      // Wait briefly to confirm post-cancel late server permission requests do not surface upward.
      await new Promise(res => setTimeout(res, 40));
      assert.equal(timeline.filter(entry => entry.startsWith('approval_requested')).length, 1);
    } finally {
      await client.close();
    }
  });

  test('steer capability is evaluated live and keeps the prompt chain open across concurrent session/prompt requests', async () => {
    // 1. Default supports_steer=false never simulates steering
    const no_steer_client = create_client('steer');
    try {
      await no_steer_client.open_session({ kind: 'new', cwd: process.cwd() });
      assert.equal(no_steer_client.can_steer(), false);
      assert.deepEqual(no_steer_client.steer('interject'), { ok: false, code: 'unsupported' });
    } finally {
      await no_steer_client.close();
    }

    // 2. Live steer with supports_steer=true
    const notes = [];
    const logged = [];
    let first_note_resolve;
    const first_note_seen = new Promise(res => { first_note_resolve = res; });

    const client = create_client('steer', {
      supports_steer: true,
      log_path: 'steer.log',
      on_output: (_path, chunk) => logged.push(JSON.parse(chunk)),
      on_detail: entry => {
        if (entry.kind === 'message' && entry.append?.includes('Working on initial prompt')) first_note_resolve();
      },
      on_note: text => notes.push(text),
    });

    try {
      await client.open_session({ kind: 'new', cwd: process.cwd() });
      assert.equal(client.can_steer(), false);
      assert.deepEqual(client.steer('too early'), { ok: false, code: 'invalid_state' });

      const turn_promise = client.prompt('initial instruction');
      await first_note_seen;
      assert.equal(client.can_steer(), true);

      const steered = client.steer('updated instruction');
      assert.equal(steered.ok, true);

      const turn = await turn_promise;
      assert.equal(client.can_steer(), false);
      assert.equal(turn.stop_reason, 'end_turn');
      assert.equal(turn.text, 'Steered with: updated instruction');
      assert.ok(logged.some(item => item.type === 'codiscuss.interjection' && item.text === 'updated instruction'));
    } finally {
      await client.close();
    }
  });

  test('unexpected process crash closes pending interactions strictly before rejecting the active turn', async () => {
    const timeline = [];
    const client = create_client('crash-with-pending', {
      supports_steer: true,
      on_approval: event => timeline.push(`${event.kind}:${event.status || 'open'}`),
      on_question: event => timeline.push(`${event.kind}:${event.status || 'open'}`),
    });

    try {
      await client.open_session({ kind: 'new', cwd: process.cwd() });
      await assert.rejects(
        async () => {
          try {
            await client.prompt('trigger crash');
          } catch (error) {
            timeline.push(`turn_failed:${error.code}`);
            assert.match(error.diagnostic, /mock transport crash/);
            throw error;
          }
        },
        error => error instanceof AcpError && error.code === 'process_exited',
      );

      assert.equal(client.can_steer(), false);
      const approval_closed_idx = timeline.indexOf('approval_resolved:closed');
      const question_closed_idx = timeline.indexOf('question_resolved:closed');
      const turn_failed_idx = timeline.indexOf('turn_failed:process_exited');
      assert.ok(approval_closed_idx > 0 && approval_closed_idx < turn_failed_idx);
      assert.ok(question_closed_idx > 0 && question_closed_idx < turn_failed_idx);
    } finally {
      await client.close();
    }
  });

  test('elicitation form questions reject undeclared fields/choices and duplicate answers, delivering valid answers once', async () => {
    const question_events = [];
    let client;
    client = create_client('question-validation', {
      on_question: event => {
        question_events.push(event);
        if (event.kind === 'question_requested') {
          assert.equal(event.title, 'Deploy settings');
          assert.equal(event.questions.length, 4);

          // Undeclared choice value
          assert.equal(
            client.respond_question(event.request_id, {
              answers: { target: 'ap-east', features: ['metrics'], replicas: 2 },
            }).code,
            'invalid_request',
          );
          // Undeclared field name
          assert.equal(
            client.respond_question(event.request_id, {
              answers: { target: 'eu', features: ['metrics'], replicas: 2, unknown: 'x' },
            }).code,
            'invalid_request',
          );
          // Out-of-range integer & missing required
          assert.equal(
            client.respond_question(event.request_id, {
              answers: { target: 'eu', features: ['metrics'], replicas: 99 },
            }).code,
            'invalid_request',
          );

          // Valid response succeeds
          const ok = client.respond_question(event.request_id, {
            answers: { target: 'eu', features: ['metrics', 'audit'], features_other: 'canary', replicas: 3 },
          });
          assert.equal(ok.ok, true);
          assert.equal(ok.status, 'answered');

          // Second response to the same question is rejected
          const dup = client.respond_question(event.request_id, {
            answers: { target: 'us', features: ['metrics'], replicas: 1 },
          });
          assert.equal(dup.code, 'invalid_state');
        }
      },
    });

    try {
      await client.open_session({ kind: 'new', cwd: process.cwd() });
      const turn = await client.prompt('deploy');
      const echoed = JSON.parse(turn.text);
      assert.deepEqual(echoed, {
        action: 'accept',
        content: { target: 'eu', features: ['metrics', 'audit'], features_other: 'canary', replicas: 3 },
      });
      assert.deepEqual(question_events.map(item => [item.kind, item.status || '']), [
        ['question_requested', ''],
        ['question_resolved', 'answered'],
      ]);
    } finally {
      await client.close();
    }
  });

  test('in-memory stream disconnect and same-chunk post-response permission callback fail-close cleanly', async () => {
    const client_to_server = new PassThrough();
    const server_to_client = new PassThrough();
    const approvals = [];
    let disconnected_error = null;

    const client = new AcpClient({
      stdin: client_to_server,
      stdout: server_to_client,
      on_approval: event => approvals.push(event),
      on_disconnect: error => { disconnected_error = error; },
    });

    const server_frames = [];
    createInterface({ input: client_to_server, crlfDelay: Infinity }).on('line', line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      server_frames.push(msg);
      if (msg.method === 'initialize') {
        server_to_client.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`);
      } else if (msg.method === 'session/new') {
        server_to_client.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'stream-sess' } })}\n`);
      } else if (msg.method === 'session/prompt') {
        if (msg.params.prompt[0].text === 'same-chunk-late') {
          // Prompt result and a late permission request arrive in the exact same write chunk.
          const batch = [
            { jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } },
            {
              jsonrpc: '2.0', id: 'late-perm', method: 'session/request_permission',
              params: {
                sessionId: 'stream-sess',
                toolCall: { toolCallId: 'late', name: 'run_command' },
                options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }],
              },
            },
          ];
          server_to_client.write(batch.map(item => `${JSON.stringify(item)}\n`).join(''));
        } else if (msg.params.prompt[0].text === 'drop-stream') {
          server_to_client.end();
        }
      }
    });

    await client.open_session({ kind: 'new', cwd: process.cwd() });
    const turn = await client.prompt('same-chunk-late');
    assert.equal(turn.stop_reason, 'end_turn');
    assert.equal(approvals.length, 0);
    await new Promise(res => setTimeout(res, 15));
    const cancelled_reply = server_frames.find(item => item.id === 'late-perm');
    assert.deepEqual(cancelled_reply?.result, { outcome: { outcome: 'cancelled' } });

    await assert.rejects(() => client.prompt('drop-stream'), error => error instanceof AcpError && error.code === 'process_exited');
    assert.ok(disconnected_error instanceof AcpError);
    await client.close();
  });

  test('tool_call without name does not leak parameter-bearing title into on_activity or detail tool label', async () => {
    const client_to_server = new PassThrough();
    const server_to_client = new PassThrough();
    const activities = [];
    const details = [];

    const client = new AcpClient({
      stdin: client_to_server,
      stdout: server_to_client,
      on_activity: (phase, tool, call_id) => activities.push({ phase, tool, call_id }),
      on_detail: item => details.push(item),
    });

    createInterface({ input: client_to_server, crlfDelay: Infinity }).on('line', line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        server_to_client.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`);
      } else if (msg.method === 'session/new') {
        server_to_client.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'title-sess' } })}\n`);
      } else if (msg.method === 'session/prompt') {
        const frames = [
          {
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'title-sess',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-read',
                kind: 'read',
                title: "Read 'C:\\Users\\example\\.codiscuss\\launches\\secret.json'",
                status: 'in_progress',
              },
            },
          },
          {
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'title-sess',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-cmd-no-kind',
                title: "Execute 'codiscuss.cmd message list --after 41145'",
                status: 'in_progress',
              },
            },
          },
          { jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } },
        ];
        server_to_client.write(frames.map(item => `${JSON.stringify(item)}\n`).join(''));
      }
    });

    await client.open_session({ kind: 'new', cwd: process.cwd() });
    await client.prompt('check');
    await client.close();

    assert.deepEqual(activities, [
      { phase: 'tool', tool: 'read', call_id: 'tc-read' },
      { phase: 'tool', tool: 'tool', call_id: 'tc-cmd-no-kind' },
    ]);
    const read_detail = details.find(item => item.id === 'tool-tc-read');
    assert.equal(read_detail?.tool, 'read');
    assert.equal(read_detail?.title, "Read 'C:\\Users\\example\\.codiscuss\\launches\\secret.json'");
  });
}
