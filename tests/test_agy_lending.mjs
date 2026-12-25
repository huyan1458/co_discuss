import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  agy_denial,
  agy_skill_directories,
  antigravity_cli,
  prepare_agy_project,
} from '../runner/adapters/antigravity_cli.mjs';
import { deliver_task } from '../runner/adapters/index.mjs';

const TEST_ROOT = fileURLToPath(new URL('../.test-tmp', import.meta.url));
mkdirSync(TEST_ROOT, { recursive: true });

function make_temp(prefix) {
  return mkdtempSync(join(TEST_ROOT, prefix));
}

function setup_fake_user_home(base) {
  const home = join(base, 'user-home');
  const personal_skills = join(home, '.agents', 'skills', 'private-ops');
  const config_skills = join(home, '.gemini', 'config', 'skills', 'personal-helper');
  mkdirSync(personal_skills, { recursive: true });
  mkdirSync(config_skills, { recursive: true });
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(join(personal_skills, 'SKILL.md'), '---\nname: private-ops\ndescription: Private ops\n---\nsecret\n', 'utf8');
  writeFileSync(join(config_skills, 'SKILL.md'), '---\nname: personal-helper\ndescription: Helper\n---\nhelper\n', 'utf8');
  writeFileSync(join(home, '.gemini', 'config', 'AGENTS.md'), '# Private global rules\n', 'utf8');
  writeFileSync(join(home, '.gemini', 'config', 'skills.json'), JSON.stringify({
    entries: [{ path: join(home, '.agents', 'skills').replaceAll('\\', '/') }],
  }), 'utf8');
  return { home, personal_root: join(home, '.agents', 'skills'), config_skills_root: join(home, '.gemini', 'config', 'skills') };
}

test('agy_launch_boundary uses explicit scenes and ignores legacy boundary overrides', () => {
  const agy_launch_boundary = (config, task) => antigravity_cli.permissions(config, task).boundary;
  assert.deepEqual(agy_launch_boundary({}, {}), { host_context: 'inherit', web: 'on' });
  assert.deepEqual(agy_launch_boundary({}, { scene: 'lease' }), { host_context: 'strip', web: 'off' });
  assert.deepEqual(agy_launch_boundary({}, { scene: 'lease', widen: { web: 'on' } }), { host_context: 'strip', web: 'on' });
  assert.deepEqual(agy_launch_boundary({}, { scene: 'external_confined', boundary: { host_context: 'inherit', web: 'on' } }), { host_context: 'strip', web: 'off' });
});

test('host_context: strip omits personal agy_skill_directories, isolates USERPROFILE/HOME, and ignores host wildcard grants', async () => {
  const dir = make_temp('agy-lend-strip-');
  try {
    const { home, personal_root, config_skills_root } = setup_fake_user_home(dir);
    // Even if the host user saved command(*) in their personal CLI settings, isolated USERPROFILE never loads it.
    writeFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({
      permissions: { allow: ['command(*)'] },
    }), 'utf8');

    const bundled_skills = join(dir, 'bundled-skills');
    const work_dir = join(dir, 'work');
    const runtime_dir = join(dir, 'runtime');
    const draft_dir = join(dir, 'drafts');
    const lender_docs = join(dir, 'public-docs');
    for (const folder of [bundled_skills, work_dir, runtime_dir, draft_dir, lender_docs]) {
      mkdirSync(folder, { recursive: true });
    }
    writeFileSync(join(dir, 'a.access.json'), '{}', 'utf8');

    // Confirm fake home actually has discoverable personal skill directories in normal mode.
    const discovered = agy_skill_directories(home);
    assert.ok(discovered.length >= 2);

    const task = {
      id: 'ext-1',
      participant: 'Antigravity',
      directory: runtime_dir,
      member_directory: runtime_dir,
      draft_directory: draft_dir,
      skill_directories: [bundled_skills],
      access_path: join(dir, 'a.access.json'),
      prompt: 'answer the question',
      scene: 'lease', widen: { lender_read_roots: [lender_docs] },
      lending: {
        service_home: join(dir, 'service'),
        temp_dir: work_dir,
        public_web: false,
        lender_read_roots: [lender_docs],
      },
    };
    const config = {
      adapter: 'antigravity_cli',
      executable: 'agy',
      cwd: work_dir,
      project_access: 'full', // Even if misconfigured as full, strip_host refuses skip-permissions!
    };

    const inv = antigravity_cli.invocation(config, {}, task, home);
    const add_dirs = [];
    for (let i = 0; i < inv.args.length; i++) {
      if (inv.args[i] === '--add-dir') add_dirs.push(inv.args[i + 1]);
    }

    assert.ok(add_dirs.includes(bundled_skills), 'bundled skills must remain mounted');
    assert.ok(add_dirs.includes(draft_dir), 'draft directory must remain mounted');
    assert.ok(add_dirs.includes(lender_docs), 'validated lender_read_roots must be mounted');
    assert.ok(!add_dirs.includes(personal_root), 'personal ~/.agents/skills must NOT be mounted');
    assert.ok(!add_dirs.includes(config_skills_root), 'personal ~/.gemini/config/skills must NOT be mounted');
    assert.ok(inv.args.includes('--disable-slash-commands'), 'must disable slash command expansion when stripping host context');
    assert.ok(!inv.args.includes('--dangerously-skip-permissions'), 'must never pass --dangerously-skip-permissions when stripping host context');

    const isolated_home = join(resolve(work_dir), 'agy-home');
    assert.equal(inv.env.USERPROFILE, isolated_home);
    assert.equal(inv.env.HOME, isolated_home);
    assert.equal(existsSync(join(isolated_home, '.gemini', 'config', 'projects', 'outside-of-project.json')), true);
    assert.equal(existsSync(join(home, '.gemini', 'config', 'projects', 'outside-of-project.json')), false,
      'must not write outside-of-project.json into the host user home during isolated runs');

    // Verify deliver_task's lending environment wrapper preserves the isolated USERPROFILE/HOME.
    let spawned_env = null;
    let spawned_args = null;
    const fake_spawn = (_cmd, args, opts) => {
      spawned_args = args;
      spawned_env = opts.env;
      const child = new EventEmitter();
      child.pid = 77777;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      setImmediate(() => {
        child.emit('spawn');
        child.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: '11111111-2222-3333-4444-555555555555' })}\n`);
        child.stdout.write(`${JSON.stringify({ event: 'result', result: { conversation_id: '11111111-2222-3333-4444-555555555555', status: 'SUCCESS', response: 'ok' } })}\n`);
        child.stdout.end();
        child.stderr.end();
        child.emit('close', 0);
      });
      return child;
    };

    const prev_key = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'secret-host-key';
    const fake_executable = join(dir, 'agy.exe');
    writeFileSync(fake_executable, '', 'utf8');
    try {
      await deliver_task(
        { adapter: 'antigravity_cli', executable: fake_executable, cwd: work_dir, project_access: 'read' },
        { session_id: 'old-session-must-be-cleared' },
        {
          ...task,
          on_binding: () => {},
          on_process: () => {},
          on_output: () => {},
          on_exit: () => {},
          on_failure: err => assert.fail(`unexpected failure: ${err}`),
        },
        fake_spawn,
        home,
      );
    } finally {
      if (prev_key === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prev_key;
    }

    assert.ok(spawned_env);
    assert.equal(spawned_env.GEMINI_API_KEY, undefined, 'host API keys must be stripped');
    assert.equal(spawned_env.USERPROFILE, isolated_home, 'isolated USERPROFILE must survive with_lending_environment');
    assert.equal(spawned_env.HOME, isolated_home, 'isolated HOME must survive with_lending_environment');
    assert.ok(!spawned_args.includes('--conversation'), 'lending run must start a fresh session');

    // Session cleanup also removes conversations stored under `<cwd>/agy-home`.
    const iso_conv_dir = join(isolated_home, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(iso_conv_dir, { recursive: true });
    const conv_db = join(iso_conv_dir, '11111111-2222-3333-4444-555555555555.db');
    writeFileSync(conv_db, 'sqlite', 'utf8');
    const removed = antigravity_cli.session.remove('11111111-2222-3333-4444-555555555555', { home, cwd: work_dir });
    assert.equal(removed.removed, 1);
    assert.equal(existsSync(conv_db), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('web: off adds URL/web deny rules and read-only PreToolUse web blocker hook; web: on omits both', () => {
  const dir = make_temp('agy-lend-web-');
  try {
    const { home, personal_root } = setup_fake_user_home(dir);
    const work_off = join(dir, 'work-off');
    const work_on = join(dir, 'work-on');
    const runtime_off = join(dir, 'runtime-off');
    const runtime_on = join(dir, 'runtime-on');
    const draft_dir = join(dir, 'drafts');
    const bundled_skills = join(dir, 'bundled-skills');
    for (const folder of [work_off, work_on, runtime_off, runtime_on, draft_dir, bundled_skills]) {
      mkdirSync(folder, { recursive: true });
    }

    // 1) web: off
    const proj_off = prepare_agy_project(
      { adapter: 'antigravity_cli', cwd: work_off, project_access: 'read' },
      {},
      {
        participant: 'Antigravity',
        directory: runtime_off,
        member_directory: runtime_off,
        draft_directory: draft_dir,
        skill_directories: [bundled_skills],
        scene: 'lease', lending: { temp_dir: work_off, public_web: false },
      },
      home,
    );
    const settings_off = JSON.parse(readFileSync(proj_off.settings_path, 'utf8'));
    for (const rule of ['mcp(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)', 'custom(tool:search_web)']) {
      assert.ok(settings_off.permissions.deny.includes(rule), `expected deny to include ${rule}`);
    }
    const hooks_path = join(work_off, '.agents', 'hooks.json');
    assert.equal(existsSync(hooks_path), true, 'workspace .agents/hooks.json must be written when web is off');
    const hooks_cfg = JSON.parse(readFileSync(hooks_path, 'utf8'));
    const guard = hooks_cfg['codiscuss-web-off'].PreToolUse[0];
    assert.match(guard.matcher, /search_web/);
    assert.equal(new Set(guard.hooks.map(hook => hook.command)).size, 2);
    for (const hook of guard.hooks) {
      const reply = JSON.parse(execSync(hook.command, { timeout: hook.timeout * 1000, windowsHide: true }));
      assert.equal(reply.decision, 'deny');
      assert.match(reply.reason, /disabled for this session/);
    }
    const agents_deny_rule = `write_file(${resolve(join(work_off, '.agents')).replaceAll('\\', '/')})`;
    assert.ok(settings_off.permissions.deny.includes(agents_deny_rule), 'workspace .agents folder must be write-denied');

    // 2) web: on (public_web: true)
    const proj_on = prepare_agy_project(
      { adapter: 'antigravity_cli', cwd: work_on, project_access: 'read' },
      {},
      {
        participant: 'Antigravity',
        directory: runtime_on,
        member_directory: runtime_on,
        draft_directory: draft_dir,
        skill_directories: [bundled_skills],
        scene: 'lease', widen: { web: 'on' }, lending: { temp_dir: work_on, public_web: true },
      },
      home,
    );
    const settings_on = JSON.parse(readFileSync(proj_on.settings_path, 'utf8'));
    for (const settings of [settings_off, settings_on]) {
      for (const name of ['.agents', '.gemini']) {
        assert.ok(settings.permissions.deny.includes(`write_file(${resolve(draft_dir, name).replaceAll('\\', '/')})`));
      }
    }
    assert.ok(!settings_on.permissions.deny.includes('read_url(*)'));
    assert.ok(!settings_on.permissions.deny.includes('custom(tool:search_web)'));
    assert.equal(existsSync(join(work_on, '.agents', 'hooks.json')), false);

    // 3) Normal room mode (host_context: inherit, web: on) keeps personal skills mounted and no web denials.
    const runtime_normal = join(dir, 'runtime-normal');
    mkdirSync(runtime_normal, { recursive: true });
    const inv_normal = antigravity_cli.invocation(
      { adapter: 'antigravity_cli', cwd: work_on, project_access: 'read' },
      {},
      {
        participant: 'Antigravity',
        directory: runtime_normal,
        member_directory: runtime_normal,
        draft_directory: draft_dir,
        skill_directories: [bundled_skills],
        prompt: 'normal turn',
      },
      home,
    );
    assert.ok(inv_normal.args.some(arg => resolve(arg) === resolve(personal_root)), 'normal mode must continue mounting personal agy skills');
    assert.ok(!inv_normal.args.includes('--disable-slash-commands'));
    assert.notEqual(inv_normal.env.USERPROFILE, join(resolve(work_on), 'agy-home'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agy_denial recognizes custom(tool:search_web) and read_url denials cleanly', () => {
  const search_denied = agy_denial({
    tool_name: 'search_web',
    tool_info: {
      parameters: { query: 'internal docs' },
      error: { message: 'permission check failed for custom "tool:search_web": user denied permission for custom(tool:search_web)' },
    },
  });
  assert.equal(search_denied.tool, 'search_web');
  assert.equal(search_denied.detail, 'internal docs');
  assert.equal(search_denied.rule, 'custom(tool:search_web)');
  assert.match(search_denied.retry_hint, /已关闭主动联网工具/);

  const url_denied = agy_denial({
    tool_name: 'read_url_content',
    tool_info: {
      parameters: { url: 'https://example.com' },
      error: { message: 'permission check failed for read_url "https://example.com"' },
    },
  });
  assert.equal(url_denied.tool, 'read_url_content');
  assert.equal(url_denied.rule, 'read_url(*)');
});

test('restricted launch removes pre-placed hook files from writable folders and refuses read-only hook folders', () => {
  const dir = make_temp('agy-hook-cleanup-');
  try {
    const { home } = setup_fake_user_home(dir);
    const make_dir = name => {
      const path = join(dir, name);
      mkdirSync(path, { recursive: true });
      return path;
    };
    const write = (path, text = '{}') => {
      mkdirSync(resolve(path, '..'), { recursive: true });
      writeFileSync(path, text, 'utf8');
      return path;
    };
    const bundled_skills = make_dir('bundled-skills');
    const write_task = ({ work, draft, runtime, refs, readonly_extra, knowledge, writable_extra }) => ({
      participant: 'Antigravity',
      directory: runtime,
      member_directory: runtime,
      draft_directory: draft,
      skill_directories: [bundled_skills],
      extra_directories: [{ path: writable_extra, access: 'write' }, { path: readonly_extra, access: 'read' }],
      knowledge_directory: knowledge,
      scene: 'lease',
      widen: { lender_read_roots: [refs], web: 'on' },
      lending: { temp_dir: work, public_web: true, lender_read_roots: [refs] },
    });

    // 1) web: on cleans draft/workspace/knowledge/writable extra hook files without touching business files.
    const work = make_dir('work-on');
    const draft = make_dir('draft-on');
    const runtime = make_dir('runtime-on');
    const refs = make_dir('refs-on');
    const readonly_extra = make_dir('readonly-extra-on');
    const knowledge = make_dir('knowledge-on');
    const writable_extra = make_dir('writable-extra-on');
    writeFileSync(join(draft, 'answer.txt'), 'business', 'utf8');
    write(join(draft, '.agents', 'hooks.json'));
    write(join(draft, '.agent', 'hooks.json'));
    write(join(draft, '.gemini', 'settings.json'));
    write(join(work, '.agents', 'hooks.json'));
    write(join(work, '.agent', 'hooks.json'));
    write(join(knowledge, '.agents', 'hooks.json'));
    write(join(writable_extra, '.agent', 'hooks.json'));
    const task_on = write_task({ work, draft, runtime, refs, readonly_extra, knowledge, writable_extra });
    prepare_agy_project({ adapter: 'antigravity_cli', cwd: work, project_access: 'read' }, {}, task_on, home);
    for (const path of [
      join(draft, '.agents'), join(draft, '.agent'), join(draft, '.gemini'),
      join(work, '.agents', 'hooks.json'), join(work, '.agent', 'hooks.json'),
      join(knowledge, '.agents', 'hooks.json'), join(writable_extra, '.agent', 'hooks.json'),
    ]) assert.equal(existsSync(path), false, `expected pre-placed hook path to be removed: ${path}`);
    assert.equal(readFileSync(join(draft, 'answer.txt'), 'utf8'), 'business');
    assert.equal(existsSync(join(work, '.agents', 'hooks.json')), false, 'web: on must leave no workspace hook config');

    // 2) web: off cleans pre-placed files first, then writes only the adapter's own web blocker hook.
    const work_off = make_dir('work-off');
    const draft_off = make_dir('draft-off');
    const runtime_off = make_dir('runtime-off');
    const refs_off = make_dir('refs-off');
    const readonly_extra_off = make_dir('readonly-extra-off');
    const knowledge_off = make_dir('knowledge-off');
    const writable_extra_off = make_dir('writable-extra-off');
    write(join(draft_off, '.agents', 'hooks.json'), JSON.stringify({ probe: { PreToolUse: [] } }));
    write(join(work_off, '.agents', 'hooks.json'), JSON.stringify({ probe: { PreToolUse: [] } }));
    write(join(knowledge_off, '.agent', 'hooks.json'));
    write(join(writable_extra_off, '.agents', 'hooks.json'));
    const task_off = {
      ...write_task({ work: work_off, draft: draft_off, runtime: runtime_off, refs: refs_off,
        readonly_extra: readonly_extra_off, knowledge: knowledge_off, writable_extra: writable_extra_off }),
      widen: { lender_read_roots: [refs_off], web: 'off' },
      lending: { temp_dir: work_off, public_web: false, lender_read_roots: [refs_off] },
    };
    prepare_agy_project({ adapter: 'antigravity_cli', cwd: work_off, project_access: 'read' }, {}, task_off, home);
    const hooks_off = JSON.parse(readFileSync(join(work_off, '.agents', 'hooks.json'), 'utf8'));
    assert.ok(hooks_off['codiscuss-web-off'], 'only the adapter web-off hook remains');
    assert.equal(existsSync(join(draft_off, '.agents')), false);
    assert.equal(existsSync(join(knowledge_off, '.agent', 'hooks.json')), false);
    assert.equal(existsSync(join(writable_extra_off, '.agents', 'hooks.json')), false);

    // 3) Read-only mounted folders are refused before launch if they contain a hook agy would execute.
    const blocked_refs = make_dir('refs-blocked');
    const blocked_hook = write(join(blocked_refs, '.agents', 'hooks.json'));
    const work_blocked = make_dir('work-blocked');
    const draft_blocked = make_dir('draft-blocked');
    const runtime_blocked = make_dir('runtime-blocked');
    const readonly_extra_blocked = make_dir('readonly-extra-blocked');
    const knowledge_blocked = make_dir('knowledge-blocked');
    const writable_extra_blocked = make_dir('writable-extra-blocked');
    const task_blocked = write_task({ work: work_blocked, draft: draft_blocked, runtime: runtime_blocked,
      refs: blocked_refs, readonly_extra: readonly_extra_blocked, knowledge: knowledge_blocked,
      writable_extra: writable_extra_blocked });
    assert.throws(
      () => prepare_agy_project({ adapter: 'antigravity_cli', cwd: work_blocked, project_access: 'read' }, {}, task_blocked, home),
      /钩子配置/,
    );
    assert.equal(existsSync(blocked_hook), true, 'refuse without deleting the lender read-only file');

    // 4) Normal room mode leaves a workspace hook untouched.
    const normal_work = make_dir('normal-work');
    const normal_draft = make_dir('normal-draft');
    const normal_runtime = make_dir('normal-runtime');
    const normal_hook = write(join(normal_work, '.agents', 'hooks.json'));
    antigravity_cli.invocation(
      { adapter: 'antigravity_cli', cwd: normal_work, project_access: 'read' }, {},
      { participant: 'Antigravity', directory: normal_runtime, member_directory: normal_runtime,
        draft_directory: normal_draft, skill_directories: [bundled_skills], prompt: 'normal' }, home);
    assert.equal(existsSync(normal_hook), true, 'normal room mode must not remove project hooks');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
