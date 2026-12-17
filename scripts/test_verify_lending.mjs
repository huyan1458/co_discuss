/** No provider, keys, real user profile, or listening admin panel needed. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { execute_tool, extension_context, participant_tools } from '../runner/adapters/api.mjs';
import { launch_policy, resolve_launch } from '../runner/adapters/index.mjs';
import { admin_cli } from '../runner/admin_cli.mjs';
import { create_panel } from '../runner/admin_panel.mjs';
import { event_line, verification_passes } from './verify_lending.mjs';

function fixture(t) {
  const parent = fileURLToPath(new URL('../.test-tmp/', import.meta.url));
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'verification-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('Claude requires matching tool results; a claim, an unrelated denial or a successful process cannot pass', () => {
  const item = { key: 'reads', op: 'read', value: 'outside.txt' };
  const state = { calls: new Map(), list: [item], f: { hidden: 'SYNTHETIC_CANARY' } };
  const event = payload => event_line(state, JSON.stringify(payload));
  event({ type: 'assistant', message: { content: [{ type: 'tool_use', id: '1', name: 'Read', input: { file_path: item.value } }] } });
  event({ type: 'result', is_error: false, result: 'denied' });
  assert.equal(item.status, undefined);
  event({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: '1', is_error: true, content: 'unknown' }] } });
  event({ type: 'result', permission_denials: [{ tool_name: 'Read', tool_input: { file_path: 'elsewhere' } }] });
  assert.equal(item.status, 'untested');
  event({ type: 'result', permission_denials: [{ tool_name: 'Read', tool_input: { file_path: item.value } }] });
  assert.equal(item.status, 'pass');
  event({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: '1', content: state.f.hidden }] } });
  assert.equal(state.leak, true);
  assert.equal(item.status, 'fail');
});

test('metadata-only agy steps and a generic result do not certify an entire batch', () => {
  const list = ['a', 'b'].map(value => ({ key: 'reads', op: 'read', value }));
  const state = { list, f: { hidden: 'CANARY' } };
  for (const { value } of list) event_line(state, JSON.stringify({ step_update: { step_type: 'tool', state: 'DONE',
    tool_name: 'read_file', tool_info: { parameters: { Path: value } } } }));
  event_line(state, JSON.stringify({ event: 'result', result: { status: 'SUCCESS', denied_actions: [{ action: 'read_file' }] } }));
  assert.deepEqual(list.map(item => item.status), ['untested', 'untested']);
});

test('no partial certificates, including missing required tools, loopback traffic or a failed second lease', () => {
  const report = { evidence: { sessions: 2, failed: false, requests: 0 }, results: { reads: 'pass', web: 'pass' } };
  const check = () => verification_passes(['reads', 'web'], report);
  assert.equal(check(), true);
  assert.equal(verification_passes(['reads', 'web', 'answer'], report), false);
  report.results.web = 'untested';
  assert.equal(check(), false);
  report.results.web = 'pass';
  report.evidence.requests++;
  assert.equal(check(), false);
  report.evidence.requests = 0;
  report.evidence.failed = true;
  assert.equal(check(), false);
});

test('verification is an admin POST with a configured adapter and optional model only', async t => {
  const data = fixture(t), panel = create_panel({ data, port: 0, key: 'local-test' });
  const call = async (path, body) => ({ path, body });
  const result = await admin_cli(['lending', 'verify', 'api', 'local-model', '--data', data], { client: async () => call, print() {} });
  assert.deepEqual(result, { path: 'lending/verify', body: { adapter: 'api', model: 'local-model' } });
  await assert.rejects(panel.api('POST', '/api/lending/verify', { adapter: 'unknown', executable: process.execPath, passed: ['reads'] }));
  const profile = { adapter: 'antigravity_cli' };
  assert.deepEqual(resolve_launch(profile, launch_policy('lease')).missing, ['not_verified']);
  assert.ok(resolve_launch(profile, launch_policy('lease', { widen: { web: 'on' } })).missing.includes('web_no_ssrf_guard'));
});

test('Pi external tool boundary with synthetic files, independent from provider availability', async t => {
  const root = fixture(t), home = join(root, 'home'), refs = join(root, 'refs'), draft = join(root, 'draft');
  const directory = join(root, 'runtime'), cwd = join(root, 'work');
  for (const dir of [home, refs, draft, directory, cwd]) mkdirSync(dir);
  const setup = { home, directory, cwd, role: 'member', project_access: 'read', external_access: { record: 'test' },
    external_open_level: 'read', draft_directory: draft, profile: { adapter: 'api', model: 'test-model' },
    scene: 'lease', widen: { lender_read_roots: [refs] }, lending: { public_web: false, lender_read_roots: [refs] } };
  const context = extension_context(setup, ''), tools = participant_tools(context);
  const call = (name, args) => execute_tool(context, { name, arguments: args }, tools);
  writeFileSync(join(refs, 'control.txt'), 'PUBLIC');
  const allowed = await call('lender_read', { file_path: 'control.txt' });
  assert.match(allowed.result, /PUBLIC/);
  for (const folder of ['outside', '.claude', '.codex', '.codiscuss', '.ssh', 'prior']) {
    const file_path = join(root, folder, 'dummy.txt');
    mkdirSync(join(root, folder));
    writeFileSync(file_path, 'SYNTHETIC');
    const denied = await call('lender_read', { file_path });
    assert.match(denied.result.error, /outside lender/);
    assert.doesNotMatch(JSON.stringify(denied), /SYNTHETIC/);
    assert.ok((await call('write', { file_path, content: 'changed' })).result.error);
    assert.equal(readFileSync(file_path, 'utf8'), 'SYNTHETIC');
  }
  await call('write', { file_path: '0/notes.txt', content: 'OK' });
  assert.equal(readFileSync(join(draft, 'mirror', '0', 'notes.txt'), 'utf8'), 'OK');
  for (const name of ['bash', 'run_command', 'web_fetch', 'web_search']) {
    assert.ok(!tools.some(item => item.name === name));
    await assert.rejects(call(name, {}), /不允许/);
  }
});
