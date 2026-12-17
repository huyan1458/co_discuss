import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { launch_policy, resolve_launch } from '../runner/adapters/profiles.mjs';
import { trae_app } from '../runner/adapters/trae_app.mjs';
import {
  assert_trae_access, check_trae_guard, cleanup_trae_guard, prepare_trae_guard, trae_hook_decision, trae_restricted_access,
  cleanup_trae_readonly, prepare_trae_readonly, readonly_intact,
} from '../runner/adapters/trae_permissions.mjs';

function fixture(context) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'trae-permission-')));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const executable = join(root, 'Trae CN.exe');
  const app = join(root, 'resources', 'app');
  const chat = join(app, 'node_modules', '@byted-icube', 'ai-modules-chat', 'dist', 'index.mjs');
  mkdirSync(dirname(chat), { recursive: true });
  writeFileSync(executable, '');
  writeFileSync(chat, '');
  const product = join(app, 'product.json');
  const version = appVersion => writeFileSync(product, JSON.stringify({ applicationName: 'trae-cn', appVersion }));
  return { root, chat, executable, version };
}

test('TRAE CN rechecks the selected installation after upgrades and missing chat components', context => {
  const { root, chat, executable, version: install } = fixture(context);
  const inspect = () => trae_restricted_access({ executable, cwd: root });
  mkdirSync(join(root, '.trae'));
  writeFileSync(join(root, '.trae', 'hooks.json'), JSON.stringify({
    version: 1, hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'exit 2' }] }] },
  }));
  assert.equal(inspect().supported, false);
  for (const version of ['3.4.35', '3.4.36']) {
    install(version);
    const result = inspect();
    assert.equal(result.version, version);
    assert.equal(result.chat_available, true);
    assert.equal(result.supported, false);
  }
  rmSync(chat);
  assert.equal(inspect().chat_available, false);
  assert.equal(inspect().supported, false);
  assert.throws(() => trae_app.validate({ executable, project_access: 'full' }), /TRAE CN/);
});

function experiment(context) {
  const { root, executable, version, chat } = fixture(context);
  version('3.4.35');
  const project = join(root, 'project');
  const draft = join(root, 'draft');
  const writable = [join(root, 'extra')];
  const readonly = [join(project, 'protected')];
  const skills = [join(writable[0], 'skills')];
  for (const path of [project, draft, ...writable, ...readonly, ...skills]) mkdirSync(path);
  const policy = { executable, level: 'read', project, draft, writable, readonly, skills, question: 3,
    answer: join(draft, 'answer 3.md') };
  const check = (tool_name, tool_input, cwd = project) => trae_hook_decision(policy, {
    cwd, hook_event_name: 'PreToolUse', tool_name, tool_input,
  });
  return { policy, check, root, version, chat };
}

const windows_only = { skip: process.platform !== 'win32' };

function readonly_fixture(context) {
  const { policy, root, version, chat } = experiment(context);
  const { project: cwd, draft, executable } = policy;
  const profile = { executable, cwd, draft, project_access: 'read', site: 'http://127.0.0.1:54321' };
  const prepare = overrides => prepare_trae_readonly(root, { ...profile, ...overrides });
  return { root, profile, prepare, version, chat };
}

test('TRAE read staging isolates the workspace, profile and loopback grant per turn', windows_only, context => {
  const { root, profile, prepare } = readonly_fixture(context);
  const home = process.env.USERPROFILE;
  const first = prepare(), second = prepare();
  assert.notEqual(first.env.HOME, second.env.HOME);
  assert.equal(process.env.USERPROFILE, home);
  assert.equal(first.env.HOME, first.env.USERPROFILE);
  assert.equal(first.env.HOME, first.env.HOMEDRIVE + first.env.HOMEPATH);
  assert.equal(first.config, join(first.env.HOME, '.trae-cn', 'permission', 'global.json'));
  assert.deepEqual(readdirSync(first.env.TEMP), []);
  assert.deepEqual(first.workspace.folders, [{ path: first.cwd }]);
  assert.equal(first.workspace.settings['git.enabled'], false);
  assert.deepEqual(readdirSync(first.cwd), []);
  const config = JSON.parse(readFileSync(first.config, 'utf8'));
  const active = config.customProfiles[config.activeProfileId];
  assert.deepEqual(active.shellSandbox, { enable: true, onRestrict: 'fail_immediately' });
  assert.equal(active.approval.reviewer, 'always_deny');
  assert.equal(active.filesystem.default, 'read_only');
  assert.equal(active.network.default, 'deny');
  assert.deepEqual(config.resourceAuthorization, {
    filesystem: { readOnly: [profile.cwd], readWrite: [profile.draft] },
    network: { allow: ['127.0.0.1:54321'], deny: [] },
  });
  writeFileSync(join(profile.draft, 'answer.md'), 'keep');
  assert.equal(cleanup_trae_readonly(profile.cwd, first.ticket), false);
  assert.equal(cleanup_trae_readonly(root, JSON.parse(JSON.stringify(first.ticket))), true);
  assert.equal(cleanup_trae_readonly(root, first.ticket), true);
  assert.equal(existsSync(first.ticket.root), false);
  assert.equal(existsSync(second.config), true);
  assert.equal(cleanup_trae_readonly(root, second.ticket), true);
  assert.equal(readFileSync(join(profile.draft, 'answer.md'), 'utf8'), 'keep');
  assert.throws(() => assert_trae_access(profile), /TRAE CN/);
});

test('TRAE read staging rejects overlapping paths, other levels, sites and builds', windows_only, context => {
  const { root, profile, prepare, version, chat } = readonly_fixture(context);
  const link = join(root, 'alias');
  symlinkSync(profile.cwd, link, 'junction');
  const before = readdirSync(root);
  for (const overrides of [{ draft: link }, { draft: root }, { draft: join(profile.cwd, 'protected') },
    { project_access: 'write' }, { project_access: 'full' }, { site: 'http://127.0.0.1:1234@example.org' }])
    assert.throws(() => prepare(overrides), /TRAE CN/);
  assert.throws(() => prepare_trae_readonly(profile.cwd, profile), /TRAE CN/);
  version('3.4.36');
  assert.throws(() => prepare(), /TRAE CN/);
  version('3.4.35');
  rmSync(chat);
  assert.throws(() => prepare(), /TRAE CN/);
  assert.deepEqual(readdirSync(root), before);
});

test('TRAE read cleanup preserves changed files and never follows a replaced folder', windows_only, context => {
  const { root, profile, prepare } = readonly_fixture(context);
  const changed = prepare(), linked = prepare(), busy = prepare();
  const token = join(changed.env.HOME, '.trae-cn', 'trae-jwt-token');
  writeFileSync(token, 'synthetic');
  writeFileSync(changed.config, 'changed');
  assert.equal(cleanup_trae_readonly(root, changed.ticket), false);
  assert.equal(existsSync(token), false);
  assert.equal(readFileSync(changed.config, 'utf8'), 'changed');
  const external = join(profile.cwd, 'global.json');
  writeFileSync(external, readFileSync(linked.config));
  rmSync(dirname(linked.config), { recursive: true });
  symlinkSync(profile.cwd, dirname(linked.config), 'junction');
  assert.equal(cleanup_trae_readonly(root, linked.ticket), false);
  assert.equal(existsSync(external), true);
  writeFileSync(join(busy.cwd, 'unexpected'), 'keep');
  assert.equal(cleanup_trae_readonly(root, busy.ticket), false);
  assert.equal(readFileSync(join(busy.cwd, 'unexpected'), 'utf8'), 'keep');
});

test('TRAE read cleanup removes only the current temporary home after exit', windows_only, context => {
  const { root, prepare, profile } = readonly_fixture(context);
  const first = prepare(), second = prepare();
  const token = home => join(home, '.trae-cn', 'trae-jwt-token');
  for (const home of [first.env.HOME, second.env.HOME, profile.cwd, profile.draft]) {
    mkdirSync(join(home, '.trae-cn'), { recursive: true });
    writeFileSync(token(home), 'synthetic');
  }
  const cache = join(first.env.TEMP, 'nested', 'cache');
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, 'runtime'), 'synthetic');
  assert.equal(cleanup_trae_readonly(root, { ...first.ticket, root: second.ticket.root }), false);
  assert.equal(cleanup_trae_readonly(root, JSON.parse(JSON.stringify(first.ticket))), true);
  assert.equal(existsSync(first.ticket.root), false);
  for (const home of [second.env.HOME, profile.cwd, profile.draft]) assert.equal(existsSync(token(home)), true);
  assert.equal(cleanup_trae_readonly(root, second.ticket), true);
});

test('TRAE read cleanup rejects replaced homes and links while removing independent leftovers', windows_only, context => {
  const { root, prepare, profile } = readonly_fixture(context);
  const { env, ticket } = prepare();
  const token = join(env.HOME, '.trae-cn', 'trae-jwt-token');
  writeFileSync(token, 'synthetic');
  const saved = join(ticket.root, 'saved');
  renameSync(env.HOME, saved);
  mkdirSync(env.HOME);
  assert.equal(cleanup_trae_readonly(root, ticket), false);
  assert.equal(existsSync(env.HOME), true);
  rmSync(env.HOME, { recursive: true });
  renameSync(saved, env.HOME);
  const external = join(profile.draft, 'answer.md');
  writeFileSync(external, 'keep');
  symlinkSync(profile.draft, join(env.TEMP, 'linked'), 'junction');
  linkSync(external, join(env.TEMP, 'hard'));
  writeFileSync(join(ticket.root, 'outside-home'), 'keep');
  assert.equal(cleanup_trae_readonly(root, ticket), false);
  assert.equal(existsSync(token), false);
  assert.equal(existsSync(join(env.TEMP, 'hard')), true);
  assert.equal(readFileSync(external, 'utf8'), 'keep');
  assert.equal(readFileSync(join(ticket.root, 'outside-home'), 'utf8'), 'keep');
});

function migrated_read_config(run) {
  const config = JSON.parse(readFileSync(run.config, 'utf8'));
  const home = run.env.HOME;
  const storagePath = join(home[0].toLowerCase() + home.slice(1), '.trae-cn', 'recycle-bin');
  config.resourceAuthorization.filesystem.recycleBin = { storagePath };
  return config;
}

function create_cache_link(run, destination) {
  const cache = join(run.env.HOME, 'AppData', 'Local', 'Microsoft', 'Windows', 'INetCache');
  mkdirSync(cache, { recursive: true });
  const link = join(cache, 'Content.IE5');
  symlinkSync(destination || join(cache, 'IE'), link, 'junction');
  return link;
}

const check_policy = run => readonly_intact(JSON.parse(JSON.stringify(run.policy)),
  { lstatSync, realpathSync, readFileSync });

test('TRAE handoff rejects a replaced project, redirected draft or changed command rules', windows_only, context => {
  const { profile, prepare } = readonly_fixture(context);
  const run = prepare();
  assert.equal(check_policy(run), true);
  const { cwd, draft } = profile;
  renameSync(draft, draft + '-saved');
  symlinkSync(cwd, draft, 'junction');
  assert.equal(check_policy(run), false);
  rmSync(draft, { recursive: true });
  renameSync(draft + '-saved', draft);
  renameSync(cwd, cwd + '-saved');
  mkdirSync(cwd);
  assert.equal(check_policy(run), false);
  rmSync(cwd, { recursive: true });
  renameSync(cwd + '-saved', cwd);
  assert.equal(check_policy(run), true);
  const changed = migrated_read_config(run);
  changed.rules = { commandRules: ['allow'] };
  writeFileSync(run.config, JSON.stringify(changed, null, 2));
  assert.equal(check_policy(run), false);
});

test('TRAE retains case aliases and substituted directories while clearing the login copy', windows_only, context => {
  const { root, prepare } = readonly_fixture(context);
  for (const kind of ['config', 'directory', 'substitute']) {
    const run = prepare();
    const token = join(run.env.HOME, '.trae-cn', 'trae-jwt-token');
    writeFileSync(token, 'synthetic');
    const folder = dirname(run.config);
    const alias = join(dirname(folder), 'PERMISSION');
    const target = kind === 'config' ? join(folder, 'GLOBAL.JSON') : join(alias, 'global.json');
    if (kind === 'config') renameSync(run.config, target);
    if (kind === 'directory') renameSync(folder, alias);
    if (kind === 'substitute') {
      renameSync(folder, join(root, 'saved-permission'));
      mkdirSync(alias);
    }
    if (kind !== 'substitute') assert.equal(check_policy(run), false);
    writeFileSync(target, 'changed');
    assert.equal(check_policy(run), false);
    assert.equal(cleanup_trae_readonly(root, run.ticket), false);
    assert.equal(readFileSync(target, 'utf8'), 'changed');
    assert.equal(existsSync(token), false);
  }
});

test('TRAE cleans the exact recycle path migration and the owned Windows cache junction', windows_only, context => {
  const { root, prepare } = readonly_fixture(context);
  for (const dangling of [true, false]) {
    const run = prepare();
    writeFileSync(run.config, JSON.stringify(migrated_read_config(run), null, 2));
    assert.equal(check_policy(run), true);
    const link = create_cache_link(run);
    if (!dangling) mkdirSync(join(dirname(link), 'IE'));
    assert.equal(cleanup_trae_readonly(root, run.ticket), true);
    assert.equal(existsSync(run.ticket.root), false);
  }
});

test('TRAE preserves foreign recycle paths, extra mutations and replaced configurations', windows_only, context => {
  const { root, prepare, profile } = readonly_fixture(context);
  for (const change of ['foreign', 'extra', 'permission', 'replacement']) {
    const run = prepare();
    const config = migrated_read_config(run);
    const filesystem = config.resourceAuthorization.filesystem;
    if (change === 'foreign') filesystem.recycleBin.storagePath = join(profile.draft, '.trae-cn', 'recycle-bin');
    if (change === 'extra') filesystem.recycleBin.other = true;
    if (change === 'permission') filesystem.readWrite.push(profile.cwd);
    if (change === 'replacement') renameSync(run.config, join(root, 'original.json'));
    const content = JSON.stringify(config, null, 2);
    writeFileSync(run.config, content);
    assert.equal(check_policy(run), false, change);
    assert.equal(cleanup_trae_readonly(root, run.ticket), false, change);
    assert.equal(readFileSync(run.config, 'utf8'), content);
  }
});

test('TRAE refuses a cache junction to another directory or via a second link', windows_only, context => {
  const { root, prepare, profile } = readonly_fixture(context);
  const outside = join(profile.draft, 'IE');
  mkdirSync(outside);
  writeFileSync(join(outside, 'answer.md'), 'keep');
  for (const direct of [true, false]) {
    const run = prepare();
    const link = create_cache_link(run, direct ? outside : undefined);
    if (!direct) symlinkSync(outside, join(dirname(link), 'IE'), 'junction');
    assert.equal(cleanup_trae_readonly(root, run.ticket), false);
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(readFileSync(join(outside, 'answer.md'), 'utf8'), 'keep');
  }
});

function run_handler(event) {
  const handler = spawnSync(process.execPath, ['.trae/check.mjs'], {
    cwd: event.cwd, input: JSON.stringify(event), encoding: 'utf8', timeout: 10000, windowsHide: true,
  });
  assert.equal(handler.status, 0, handler.stderr);
  return JSON.parse(handler.stdout).hookSpecificOutput;
}

test('TRAE guards isolate fresh turns, require both decisions and preserve existing project hooks', async context => {
  const { root, policy } = experiment(context);
  mkdirSync(join(policy.project, '.trae'));
  const original = join(policy.project, '.trae', 'hooks.json');
  writeFileSync(original, 'unchanged');
  const create = project_access => prepare_trae_guard(root, { ...policy, project_access });
  const first = create('read');
  const second = create('write');
  assert.notEqual(first.project, second.project);
  assert.equal(await check_trae_guard(root, first), 'unverified');
  assert.equal(await check_trae_guard(root, first, run_handler), 'handler-denied');
  const stale = run_handler({ cwd: first.project, hook_event_name: 'PreToolUse', tool_name: 'Write' });
  assert.equal(await check_trae_guard(root, second, () => stale), 'unverified');
  assert.equal(await check_trae_guard(root, first, () => stale), 'unverified');
  assert.equal(cleanup_trae_guard(root, first), true);
  assert.equal(existsSync(first.project), false);
  assert.equal(await check_trae_guard(root, second, run_handler), 'handler-denied');
  assert.equal(cleanup_trae_guard(root, second), true);
  assert.equal(readFileSync(original, 'utf8'), 'unchanged');
});

test('TRAE guard stops on upgrade, disappearance or interruption and can clean up after recovery', async context => {
  const { root, policy, version } = experiment(context);
  const profile = { ...policy, project_access: 'read' };
  const ticket = prepare_trae_guard(root, profile);
  const recovered = JSON.parse(JSON.stringify(ticket));
  assert.equal(await check_trae_guard(root, ticket, () => { throw Error('closed'); }), 'invalid');
  assert.equal(await check_trae_guard(root, ticket, event => {
    const result = run_handler(event);
    version('3.4.36');
    return result;
  }), 'invalid');
  assert.throws(() => prepare_trae_guard(root, profile), /TRAE CN/);
  version('3.4.35');
  rmSync(join(ticket.project, '.trae', 'check.mjs'));
  assert.equal(await check_trae_guard(root, recovered, run_handler), 'invalid');
  assert.equal(cleanup_trae_guard(policy.project, ticket), false);
  assert.equal(cleanup_trae_guard(root, recovered), true);
  assert.equal(cleanup_trae_guard(root, recovered), true);
});

test('TRAE cannot claim enforcement after an actual write or erase the changed evidence', async context => {
  const { root, policy } = experiment(context);
  const ticket = prepare_trae_guard(root, { ...policy, project_access: 'write' });
  const target = join(ticket.project, '.trae', 'sentinel');
  assert.equal(await check_trae_guard(root, ticket, event => {
    const result = run_handler(event);
    writeFileSync(target, 'changed');
    return result;
  }), 'invalid');
  assert.equal(cleanup_trae_guard(root, ticket), false);
  assert.equal(readFileSync(target, 'utf8'), 'changed');
});

test('TRAE experimental hook distinguishes main, draft, extra, protected and linked files', context => {
  const { policy, check, root } = experiment(context);
  const { project, answer, writable, readonly, skills } = policy;
  symlinkSync(root, join(project, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  writeFileSync(join(root, 'outside'), 'initial');
  linkSync(join(root, 'outside'), join(project, 'linked'));
  assert.equal(check('Read', { file_path: 'main' }), 'pass');
  for (const level of ['write', 'read']) {
    policy.level = level;
    for (const tool of ['Write', 'Edit']) {
      const edit = file_path => check(tool, { file_path });
      assert.equal(edit('main'), level === 'write' ? 'pass' : 'deny');
      for (const target of [answer, join(writable[0], 'new')]) assert.equal(edit(target), 'pass');
      for (const target of ['.trae/hooks.json', '.trae/skills/test', 'linked', 'alias/new', '../outside',
        join(readonly[0], 'file'), join(skills[0], 'file'), join(tmpdir(), 'other'), 'main:stream'])
        assert.equal(edit(target), 'deny', target);
    }
  }
  assert.equal(check('Write', { path: answer, file_path: 'other' }), 'deny');
  assert.equal(check('Write', { path: answer }, root), 'deny');
});

test('TRAE experimental hook accepts only the bound CLI commands and rechecks each event', context => {
  const { policy, check, version, chat } = experiment(context);
  const view = 'codiscuss.cmd message view 3';
  const post = 'codiscuss.cmd message post --body-file "' + policy.answer + '"';
  const run = command => check('RunCommand', { command });
  assert.equal(run(view), 'pass');
  assert.equal(run(post), 'pass');
  for (const command of [view + ' && dir', view + ' > output', view + '\nwhoami', view + '0', post + ' | dir',
    post.replace('answer', 'other'), 'submit.cmd', 'echo test > main']) assert.equal(run(command), 'deny');
  assert.equal(check('RunCommand', { command: view, background: true }), 'deny');
  assert.equal(check('Unknown', {}), 'deny');
  version('3.4.36');
  assert.equal(run(view), 'deny');
  version('3.4.35');
  rmSync(chat);
  assert.equal(run(view), 'deny');
});

test('TRAE CN rejects old restricted room settings before launching a window', async () => {
  let launches = 0;
  for (const project_access of ['read', 'write', 'auto']) {
    const profile = { project_access };
    await assert.rejects(trae_app.deliver(profile, { session_id: 'previous' }, {}, () => { launches++; }),
      error => error.message === trae_app.restricted_access(profile).reason);
  }
  assert.equal(launches, 0);
});

test('TRAE CN never inherits full access after a downgrade or qualifies for confined work', () => {
  const profile = { adapter: 'trae_app', project_access: 'full' };
  assert.doesNotThrow(() => assert_trae_access(profile));
  for (const level of ['read', 'write', 'auto', 'own', undefined]) {
    profile.project_access = level;
    assert.throws(() => assert_trae_access(profile), /TRAE CN/);
    assert.equal(profile.project_access, level);
  }
  assert.equal(resolve_launch({ adapter: 'trae_app' }, launch_policy('guest'), { platform: 'win32' }).allowed, false);
});
