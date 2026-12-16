import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { DiscussionStore } from '../runner/discussion_runner.mjs';
import { FreeRoomRunner } from '../runner/free_runner.mjs';
import { applicable_text, citable_entries, experience_entries_revision } from '../runner/host_experience.mjs';
import { apply_strategy_trial, strategy_scope } from '../runner/strategy_trials.mjs';

const rule = (id, text) => ({ id, text, enabled: true });
const save = (settings, room_id, entries) => apply_strategy_trial(settings, { action: 'trial_save', room_id, entries });
const promote = (settings, room_id) => apply_strategy_trial(settings, { action: 'trial_promote', room_id });

function settings_fixture() {
  const entries = [{ ...rule('model', 'Default model'), source: { message_id: 1 }, uses: 2 }, rule('review', 'Review once')];
  const organized = { entries_revision: experience_entries_revision({ entries }), text: 'Default model. Review once.' };
  return { host_experience: { entries, organized, suggestions: [] } };
}

async function delivery_fixture(context, settings) {
  const synced = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    if (request.url.endsWith('/host-experience')) {
      const { experience, execution_id } = JSON.parse(body);
      synced.push([request.url, experience, execution_id]);
      if (request.url.includes('/offline/')) response.statusCode = 503;
    }
    response.end(JSON.stringify({ status: 'dispatched', messages: [], links: [] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const previous = process.env.DISCUSS_ENTRY_PORT;
  process.env.DISCUSS_ENTRY_PORT = String(server.address().port);
  context.after(() => {
    if (previous === undefined) delete process.env.DISCUSS_ENTRY_PORT;
    else process.env.DISCUSS_ENTRY_PORT = previous;
    return new Promise(resolve => server.close(resolve));
  });
  const home = mkdtempSync(join(tmpdir(), 'strategy-rooms-'));
  const site = `http://127.0.0.1:${server.address().port}`;
  const make_task = async (room, id, role = 'host', resume = '') => {
    writeFileSync(join(home, 'launch-settings.json'), JSON.stringify(settings));
    const config = { mode: 'free', site, room, directory: join(home, room), api_home: home, token: 'owner',
      project: resolve('.'), members: { Codex: { token: 'm'.repeat(32) } }, participants: { Codex: { adapter: 'codex' } } };
    const store = new DiscussionStore(config.directory);
    context.after(() => store.close());
    let delivered;
    const runner = new FreeRoomRunner(config, store, async (_profile, _binding, task) => {
      delivered = task;
      return { status: 'accepted' };
    });
    const member = { name: 'Codex', id: 1, role, access: 'runner' };
    runner.room = { host_strategy: 'Keep room pacing', members: [member] };
    runner.save(member.name, { execution_id: id, status: 'delivering' });
    await runner.invoke(member, { id, read_until: 0, requests: [{ id, message_id: id, purpose: 'ask' }] }, { resume });
    return delivered;
  };
  return { make_task, synced };
}

test('host documents sync on new execution IDs, keeping a resumed delivery bound to its own version', async context => {
  const settings = settings_fixture();
  settings.host_experience.documents = { version: 1, strategy: '## 通用\nOriginal', memory: '' };
  const { make_task, synced } = await delivery_fixture(context, settings);
  assert.match((await make_task('alpha', 21)).prompt, /v1:strategy:2\] Original/);
  settings.host_experience.documents = { version: 2, strategy: '## 通用\nRevised', memory: '' };
  assert.match((await make_task('alpha', 21, 'host', 'Continue')).prompt, /v1:strategy:2\] Original/);
  assert.match((await make_task('alpha', 22)).prompt, /v2:strategy:2\] Revised/);
  assert.deepEqual(synced.map(([, rows, id]) => [id, rows.at(-1).text]), [[21, 'Original'], [22, 'Revised']]);
  const recovered = await make_task('alpha', 23, 'host', 'Continue');
  assert.match(recovered.prompt, /v2:strategy:2\] Revised/);
  assert.equal(synced.at(-1)[2], 23);
});

test('host documents still reach the host if the citation endpoint is unavailable', async context => {
  const settings = settings_fixture();
  settings.host_experience.documents = { version: 1, strategy: '## 通用\nOriginal', memory: '' };
  const { make_task } = await delivery_fixture(context, settings);
  assert.match((await make_task('offline', 24)).prompt, /v1:strategy:2\] Original/);
});

test('two rooms keep separate prompts and citations through a trial, restart and next wake', async context => {
  const settings = settings_fixture();
  const { make_task, synced } = await delivery_fixture(context, settings);
  const [model, review] = settings.host_experience.entries;
  save(settings, 'alpha', [{ ...model, text: 'Trial model' }, review]);
  assert.equal(settings.strategy_trials.alpha.length, 1);
  assert.doesNotMatch(JSON.stringify(settings.strategy_trials), /source|message_id|uses/);
  assert.match((await make_task('beta', 1)).prompt, /Default model\. Review once\./);
  assert.doesNotMatch((await make_task('alpha', 1, 'member')).prompt, /Trial model|Keep room pacing/);
  review.text = 'Review twice';
  const first = await make_task('alpha', 2);
  assert.match(first.prompt, /Trial model[\s\S]*Review twice[\s\S]*Keep room pacing/);
  assert.doesNotMatch(first.prompt, /Default model/);
  assert.match((await make_task('beta', 2)).prompt, /Default model[\s\S]*Review twice/);
  apply_strategy_trial(settings, { action: 'trial_end', room_id: 'alpha' });
  const resumed = await make_task('alpha', 2, 'host', 'Continue');
  assert.match(resumed.prompt, /Trial model/);
  assert.equal(resumed.expert_prompt_hash, first.expert_prompt_hash);
  const next = await make_task('alpha', 3);
  assert.match(next.prompt, /Default model[\s\S]*Review twice[\s\S]*Keep room pacing/);
  assert.notEqual(next.expert_prompt_hash, first.expert_prompt_hash);
  assert.deepEqual(synced.map(([path, rows]) => [path, ...rows.map(row => row.text)]), [
    ['/api/rooms/alpha/host-experience', 'Trial model', 'Review twice'],
    ['/api/rooms/alpha/host-experience', 'Default model', 'Review twice'],
  ]);
});

test('trial expiry follows dispatch time without changing preferences, saved differences or promoted rules', context => {
  const minute = 60_000;
  context.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const expires_at = new Date(Date.now() + minute).toISOString();
  const permanent = rule('keep', 'Permanent');
  const disabled = { ...rule('off', 'Disabled'), enabled: false, expires_at };
  const settings = { host_experience: { entries: [permanent, disabled], suggestions: [] } };
  save(settings, 'alpha', [permanent, disabled, { ...rule('trial', 'Temporary'), expires_at }]);
  const original = structuredClone(settings);
  const active = strategy_scope(settings, 'alpha');
  assert.deepEqual(active.entries.map(item => item.expired), [false, false, false]);
  assert.match(applicable_text(active), /Temporary/);
  assert.deepEqual(citable_entries(active).map(item => item.id), ['keep', 'trial']);

  context.mock.timers.tick(minute);
  const expired = strategy_scope(settings, 'alpha');
  assert.deepEqual(expired.entries.map(item => item.expired), [false, true, true]);
  assert.deepEqual(expired.entries.map(item => item.enabled), [true, false, true]);
  assert.deepEqual(expired.changes, active.changes);
  assert.doesNotMatch(applicable_text(expired), /Temporary/);
  assert.deepEqual(citable_entries(expired).map(item => item.id), ['keep']);
  save(settings, 'alpha', expired.entries);
  assert.deepEqual(settings, original);

  promote(settings, 'alpha');
  assert.deepEqual(strategy_scope(settings).entries.map(item => item.expired), [false, true, true]);
  assert.ok(settings.host_experience.entries.every(item => !Object.hasOwn(item, 'expired')));
  assert.equal(settings.host_experience.entries.at(-1).enabled, true);
  assert.doesNotMatch(applicable_text(settings.host_experience), /Temporary/);
  assert.deepEqual(citable_entries(settings.host_experience).map(item => item.id), ['keep']);
});

test('promotion merges only edits, additions, disables and removals, retaining unrelated defaults and room trials', () => {
  const settings = settings_fixture();
  const [model, review] = settings.host_experience.entries;
  settings.host_experience.entries.push(rule('drop', 'Discard'));
  save(settings, 'alpha', [{ ...model, text: 'Changed' }, { ...review, enabled: false }, { text: 'Added', source: 'untrusted' }]);
  save(settings, 'beta', [...settings.host_experience.entries, rule('beta-only', 'Other trial')]);
  model.uses++;
  settings.host_experience.entries.push(rule('later', 'New default'));
  const scope = strategy_scope(settings, 'alpha');
  assert.equal(scope.changes.length, 4);
  assert.ok(scope.changes.every(change => !change.conflict));
  promote(settings, 'alpha');
  const { entries } = settings.host_experience;
  assert.deepEqual(entries.map(item => item.text), ['Changed', 'Review once', 'New default', 'Added']);
  assert.equal(entries[0].uses, 3);
  assert.deepEqual(entries[0].source, model.source);
  assert.equal(entries[1].enabled, false);
  assert.deepEqual(entries[3].source, { kind: 'user' });
  assert.equal(strategy_scope(settings, 'alpha').trial, false);
  assert.equal(strategy_scope(settings, 'beta').entries.at(-1).text, 'Other trial');
});

test('same-rule conflicts survive unrelated draft edits and reject the whole promotion until resolved', () => {
  const settings = settings_fixture();
  const [model, review] = settings.host_experience.entries;
  save(settings, 'alpha', [{ ...model, text: 'Trial' }, review]);
  model.text = 'Concurrent edit';
  const { changes, entries } = strategy_scope(settings, 'alpha');
  assert.equal(changes[0].before.text, model.text);
  assert.equal(changes[0].after.text, 'Trial');
  assert.equal(changes[0].conflict, true);
  save(settings, 'alpha', [entries[0], { ...review, text: 'Edited review' }]);
  const before = structuredClone(settings);
  assert.throws(() => promote(settings, 'alpha'), { code: 'strategy_trial_conflict', http_status: 409 });
  assert.deepEqual(settings, before);
  model.text = 'Trial';
  assert.deepEqual(strategy_scope(settings, 'alpha').changes.map(change => change.id), ['review']);
  promote(settings, 'alpha');
  assert.equal(settings.host_experience.entries[1].text, 'Edited review');
});

test('legacy text is preserved and invalid trial input cannot partially overwrite a saved trial', () => {
  const original = '  Original\n\nparagraph  ';
  const settings = { system_prompts: { host: original } };
  const [legacy] = strategy_scope(settings).entries;
  save(settings, 'alpha', [legacy, rule('extra', 'Extra')]);
  const before = structuredClone(settings);
  for (const entries of [null, [legacy, legacy], [{ text: ' ' }], [{ text: 'Extra', expires_at: 'invalid' }],
    Array.from({ length: 21 }, () => ({ text: 'Extra' }))]) {
    assert.throws(() => save(settings, 'alpha', entries));
    assert.deepEqual(settings, before);
  }
  promote(settings, 'alpha');
  assert.equal(settings.host_experience.entries[0].text, original);
});
