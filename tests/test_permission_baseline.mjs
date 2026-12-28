/**
 * Step 0, before the permission refactor. The inputs deliberately cross even tiers the
 * product never dispatches. Admission and translation are separate contracts.
 */
import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { pi_native as native_pi_permissions } from './permission_fixtures.mjs';
import { extension_context, participant_tools } from '../runner/adapters/api.mjs';
import { pi_delivery } from '../runner/adapters/api_pi.mjs';
import { claude } from '../runner/adapters/claude.mjs';
import { codex_profile as codex_permissions } from './permission_fixtures.mjs';
import { adapter_of, launch_policy, resolve_launch } from '../runner/adapters/index.mjs';

const TEST_ROOT = fileURLToPath(new URL('../.test-tmp', import.meta.url));
const ADAPTER_DIR = fileURLToPath(new URL('../runner/adapters', import.meta.url));
const DSH_VERSION = '0.3.0-rc.3';
const SESSION = '00000000-0000-4000-8000-000000000000';
const GROUP_COMMANDS = ['channel send', 'launch host-control create-room', 'launch host-control room-post',
  'launch host-control windows', 'attachment list', 'attachment download', 'memory view', 'memory append', 'memory replace'];
const SCENES = ['member', 'chat', 'group', 'external_off', 'external_on', 'lease_off', 'lease_on'];
const FOUR = ['read', 'write', 'auto', 'full'], THREE = ['read', 'write', 'full'];
const LEVELS = {
  claude: FOUR, codex_cli: FOUR, antigravity_cli: THREE, codebuddy: FOUR, api: THREE,
  grok_cli: FOUR, deepseek_harness: THREE, doubao: THREE, trae_cli: THREE,
};

const ENVIRONMENT = { CODISCUSS_LANG: 'zh-CN', CODISCUSS_NO_DESKTOP: '0' };
const previous = Object.fromEntries([...Object.keys(ENVIRONMENT), 'CODEX_HOME'].map(name => [name, process.env[name]]));
let root, probe;
before(() => {
  mkdirSync(TEST_ROOT, { recursive: true });
  root = realpathSync.native(mkdtempSync(join(TEST_ROOT, 'permission-baseline-')));
  writeFileSync(join(root, 'config.toml'), '[windows]\nsandbox = "elevated"\n');
  Object.assign(process.env, ENVIRONMENT, { CODEX_HOME: root });
  // No real CLI, PowerShell user environment lookup, model or account is needed.
  if (process.platform === 'win32') {
    probe = mock.method(child_process, 'execFile', (file, args, options, callback) => {
      assert.equal(file, 'powershell.exe');
      callback(null, '{}');
    });
    syncBuiltinESMExports();
  }
});
after(() => {
  if (probe) { probe.mock.restore(); syncBuiltinESMExports(); }
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

function fixture(adapter, name) {
  const base = join(root, name);
  const directory = name => {
    const path = join(base, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  // Real files only for adapters that validate roots, inspect installation metadata or write rules.
  const home = directory('user');
  let executable = 'fixture-cli';
  if (adapter === 'deepseek_harness') {
    executable = join(directory('dsh/lib'), 'bin.js');
    writeFileSync(executable, '');
    writeFileSync(join(base, 'dsh/package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: DSH_VERSION }));
  }
  if (adapter === 'trae_cli') {
    executable = join(base, 'traex.exe');
    writeFileSync(executable, '');
  }
  if (adapter === 'claude' || adapter === 'api') directory('user/.agents/skills');
  if (adapter === 'antigravity_cli') directory('user/.gemini/config/skills');
  return { base, home, executable, directory };
}

function inputs(adapter, project_access, scene, paths) {
  const { directory, executable } = paths;
  const group = scene === 'group', service = scene === 'service', lease = scene.startsWith('lease_');
  const external = lease || scene.startsWith('external_'), public_web = scene.endsWith('_on');
  const cwd = directory(group ? 'empty' : service ? 'order' : external ? 'work' : 'project');
  const config = { adapter, project_access, cwd, executable };
  const home = directory('service'), member_directory = directory('run/member'), draft_directory = directory('draft');
  const extra_directories = [{ path: directory('refs'), access: 'read' }, { path: directory('out'), access: 'write' }];
  const access_path = join(member_directory, 'access.json');
  if (adapter === 'claude') writeFileSync(access_path, '{}');
  const skill = directory('skills');
  writeFileSync(join(skill, 'SKILL.md'), 'fixture');
  const task = {
    scene: service ? 'service_room' : group ? 'group_window' : scene,
    id: 'turn', participant: 'agent', prompt: 'task', directory: directory('run'), member_directory, access_path,
    draft_directory, scratch_directory: directory('draft/tmp'), skill_directories: [skill], skill_roots: [skill], extra_directories,
    api_context: { home, cwd, project_access, extra_directories, draft_directory, role: 'member', mode: 'free' },
    ...(scene === 'chat' ? { chat: true, on_approval() {} } : {}),
    ...(scene === 'guest' ? { protection: { level: 'conservative' } } : {}),
    ...(service ? { service_room: true } : {}),
    ...(group ? { extra_commands: [...GROUP_COMMANDS], protected_workspace_paths: [join(cwd, '.agents')] } : {}),
    ...(!external && !service ? { knowledge_directory: directory('knowledge'), attachment_directories: [directory('files')] } : {}),
  };
  if (group) Object.assign(task.api_context, { channel_send_access: access_path, moss_window_access: access_path });
  if (external) {
    const lending = { service_home: home, temp_dir: cwd, public_web, lender_read_roots: lease ? [directory('library')] : [] };
    if (lease) lending.lease_id = 'loan';
    task.lending = lending;
    task.scene = lease || public_web ? 'lease' : 'external_confined';
    task.widen = { web: public_web ? 'on' : 'off', lender_read_roots: lending.lender_read_roots };
    Object.assign(task.api_context, { external_access: {}, external_open_level: 'read' });
  }
  return { config, task };
}

const slash = value => value.replaceAll('\\', '/');
const read_json = path => JSON.parse(readFileSync(path, 'utf8'));

// Replace just the fixture prefix (including Claude's //drive form), runtime and package paths.
// Preserve order, duplicates, rule syntax, and the relationship between generated names and their uses.
function normalize(result, base) {
  const path = slash(base);
  const rule = '/' + path.replace(/^([a-z]):/i, (_, drive) => '/' + drive.toLowerCase());
  function clean(value) {
    if (value.startsWith(base) || value.startsWith(ADAPTER_DIR)) value = slash(value);
    return value.replaceAll(rule, '//fixture').replaceAll(path, '/fixture').replaceAll(base, '/fixture')
      .replaceAll(slash(ADAPTER_DIR), '/adapters').replaceAll(ADAPTER_DIR, '/adapters')
      .replaceAll(slash(process.execPath), '/node');
  }
  return JSON.parse(JSON.stringify(result, (key, value) => typeof value === 'string' ? clean(value) : value)
    .replaceAll(path, '/fixture'));
}

function capture_session(args) {
  const id = args.indexOf('--session-id') + 1;
  assert.match(args[id], /^[a-f0-9-]{36}$/);
  args[id] = 'SESSION';
  return args;
}

async function claude_launch(config, task, home) {
  // Capture the complete launch including private auto-mode prompts. Stop before any process starts.
  const stop = new Error('captured');
  let launch;
  await assert.rejects(claude.deliver(config, {}, task, (file, args, { env }) => {
    launch = { args: capture_session(args), extra: JSON.parse(env.CODISCUSS_EXTRA_COMMANDS), memory: env.CLAUDE_CODE_DISABLE_AUTO_MEMORY };
    throw stop;
  }, home), error => error === stop);
  return launch;
}

function codex_launch(config, task, platform) {
  let result;
  try { result = codex_permissions(config, task, platform); }
  catch (error) {
    if (error.delivery_status !== 'not_sent') throw error;
    return { status: error.delivery_status, reason: error.message };
  }
  const { name } = result;
  if (name) assert.match(name, /^codiscuss-[a-f0-9-]{36}$/);
  if (result.mxc) {
    const windows = result.mxc.env.SYSTEMROOT;
    assert.ok(windows);
    if (process.env.SystemRoot) assert.equal(windows, process.env.SystemRoot);
    result.mxc.env.SYSTEMROOT = 'SYSTEM';
    result.args = result.args.map(arg => arg.replace(JSON.stringify(windows), '"SYSTEM"'));
  }
  return name ? JSON.parse(JSON.stringify(result).replaceAll(name, 'PROFILE')) : result;
}

async function check_codex_bridge(config, task, expected, base) {
  const invoke = () => adapter_of('codex_cli').invocation(config, {}, task);
  if (expected.status) {
    assert.throws(invoke, { delivery_status: expected.status, message: expected.reason });
    return;
  }
  const { args, input, check } = invoke();
  const payload = JSON.parse(input);
  assert.equal(payload.full, !expected.name);
  assert.equal(payload.auto, expected.args.includes('approvals_reviewer="auto_review"') ? true : undefined);
  assert.deepEqual(args.slice(0, 2), [join(ADAPTER_DIR, 'codex_bridge.mjs'), config.executable]);
  if (!expected.name) {
    assert.equal(payload.permissions, undefined);
    assert.equal(check, undefined);
    assert.deepEqual(args.slice(2), []);
    return;
  }
  assert.match(payload.permissions, /^codiscuss-[a-f0-9-]{36}$/);
  const system = JSON.stringify(process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows');
  const options = args.slice(2).map(arg => arg.replaceAll(payload.permissions, 'PROFILE').replace(system, '"SYSTEM"'));
  assert.deepEqual(normalize(options, base), expected.args);
  // Stop at the preflight spawn, verifying that it checks the very profile sent to the bridge.
  const stop = new Error('captured');
  await assert.rejects(check((file, argv) => {
    assert.equal(file, config.executable);
    assert.deepEqual(argv, ['app-server', ...args.slice(2)]);
    throw stop;
  }), error => error === stop && error.delivery_status === 'not_sent');
}

function pi_launch(config, task, home) {
  const setup = { ...task.api_context, profile: { ...config, model: 'fixture', base_url: 'https://api.deepseek.com' },
    directory: task.directory, scene: task.scene, widen: task.widen, lending: task.lending };
  const context = extension_context(setup, 'fixture');
  const tools = participant_tools(context).map(tool => tool.name);
  // Exercise the translator even on synthetic external inputs. The actual external Pi launch
  // skips native skills and disables built-ins. Only the relay's tools are active there.
  const native = native_pi_permissions(config, task, config.cwd, home);
  const stop = new Error('captured');
  let args;
  assert.throws(() => pi_delivery({
    cli: 'pi', profile: setup.profile, key: 'fixture', binding: {}, task, service_home: setup.home,
    skill_directories: setup.external_access ? [] : native.skill_directories,
    spawn_process(file, argv) { args = argv; throw stop; },
  }), error => error === stop);
  return { native, tools, no_web: context.no_web, args: capture_session(args) };
}

function agy_launch(config, task, home) {
  const { args, env } = adapter_of(config.adapter).invocation(config, {}, task, home);
  const settings = read_json(args[args.indexOf('--settings') + 1]);
  const hooks = join(config.cwd, '.agents', 'hooks.json');
  const personal = env.HOME === process.env.HOME && env.USERPROFILE === process.env.USERPROFILE;
  return { args, settings, boundary: adapter_of(config.adapter).permissions(config, { ...task, user_home: home }).boundary,
    ...(personal ? {} : { home: env.HOME, profile: env.USERPROFILE }), ...(existsSync(hooks) ? { hooks: read_json(hooks) } : {}) };
}

async function launch(config, task, home) {
  const { adapter } = config;
  if (adapter === 'claude') return claude_launch(config, task, home);
  if (adapter === 'codex_cli') return codex_launch(config, task, 'win32');
  if (adapter === 'antigravity_cli') return agy_launch(config, task, home);
  if (adapter === 'api') return pi_launch(config, task, home);
  const { args, env } = adapter_of(adapter).invocation(config, {}, { ...task, grok_session: SESSION, codebuddy_session: SESSION }, home);
  if (adapter === 'deepseek_harness') return { args, patches: args.flatMap((arg, i) => arg === '--patch' ? [read_json(args[i + 1])] : []) };
  if (adapter === 'codebuddy') return { args, writable: JSON.parse(env.CODISCUSS_WRITABLE),
    protected: JSON.parse(env.CODISCUSS_PROTECTED_WORKSPACE_PATHS), extra: JSON.parse(env.CODISCUSS_EXTRA_COMMANDS) };
  return { args };
}

// Frozen launch values captured from the pre-refactor adapters. Keep long, repeated lists
// in one place. These expectations do not consult adapter declarations or runner defaults.
const ROOM = [
  'room', 'message', 'turn', 'state', 'goal', 'mode', 'review', 'sequence', 'question', 'execution', 'health', 'schema', 'skill',
  'launch workflow-check', 'launch workflow-save', 'launch workflow-adopt', 'launch workflow-promote', 'launch workflow-join', 'launch workflow-leave',
  'launch host-control', 'launch experience-propose', 'launch quota', 'attachment', 'launch image', 'site', 'share-card', 'daemon',
];
const REPO = ['repo'];
const FIX = '/fixture/', MEMBER = FIX + 'run/member', DRAFT = FIX + 'draft', KNOWLEDGE = FIX + 'knowledge';
const SKILLS = FIX + 'skills', GLOBAL = FIX + 'user/.agents/skills', LIBRARY = FIX + 'library';
const REFS = FIX + 'refs', OUT = FIX + 'out', FILES = FIX + 'files', PROJECT = FIX + 'project';
const EMPTY = FIX + 'empty', WORK = FIX + 'work', META = EMPTY + '/.agents';
const EXPECTED_SCENES = {
  member:       { cwd: PROJECT, extra: [] },
  chat:         { cwd: PROJECT, extra: [], chat: true },
  group:        { cwd: EMPTY,   extra: GROUP_COMMANDS, group: true },
  external_off: { cwd: WORK,    extra: REPO, external: true, offline: true },
  external_on:  { cwd: WORK,    extra: REPO, external: true },
  lease_off:    { cwd: WORK,    extra: REPO, external: true, library: true, offline: true },
  lease_on:     { cwd: WORK,    extra: REPO, external: true, library: true },
  service:      { cwd: FIX + 'order', extra: [], service: true },
};
const stream = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--session-id'];
const web = ['WebSearch', 'WebFetch'];
// Independent snapshot of reserved paths across software sharing one project.
const reserved = [
  '.agents/skills', '.codex/skills', '.codex/rules', '.codex/config.toml', '.codex/hooks.json',
  '.claude/skills', '.claude/rules', '.claude/hooks', '.claude/settings.json', '.claude/settings.local.json',
  '.codebuddy/skills', '.codebuddy/rules', '.codebuddy/hooks', '.codebuddy/settings.json', '.codebuddy/settings.local.json', '.codebuddy/hooks.json',
  '.grok/skills', '.grok/rules', '.grok/hooks', '.grok/settings.json', '.grok/settings.local.json', '.grok/hooks.json',
  '.doubao/skills', '.doubao/rules', '.doubao/settings.json', '.doubao/settings.local.json', '.doubao/hooks.json',
  '.dsh/skills', '.dsh/rules', '.dsh/hooks', '.dsh/settings.json', '.dsh/settings.local.json', '.dsh/hooks.json',
  '.trae/skills', '.trae/rules', '.trae/hooks', '.trae/hooks.json', '.trae/settings.local.json',
  '.trae-cn/skills', '.trae-cn/rules', '.trae-cn/hooks.json', '.trae-cn/settings.local.json',
  '.agents/rules', '.agents/hooks', '.agent/skills', '.agent/rules', '.gemini/skills', '.gemini/rules', '.agents/hooks.json', '.agents/skills.json', '.agent/hooks.json', '.gemini/settings.json', '.gemini/settings.local.json',
  '.pi/skills', '.pi/extensions', '.pi/settings.json',
];
const project_skills = cwd => [cwd, OUT].flatMap(root => reserved.map(path => root + '/' + path));
const edit_pattern = path => /\.(json|toml)$/.test(path) ? path : path + '/**';
const shell_rules = (extra, suffix) => [...ROOM, ...extra].flatMap(command => [
  'Bash(codiscuss ' + command + suffix, 'PowerShell(codiscuss ' + command + suffix,
  'Bash(codiscuss.cmd ' + command + suffix, 'PowerShell(codiscuss.cmd ' + command + suffix,
]);

const SHELL = { matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: '"/node" "/adapters/claude_lockdown_hook.mjs"' }] };
const EDIT = { matcher: 'Edit|MultiEdit|Write|NotebookEdit', hooks: [
  { type: 'command', command: '"/node" "/adapters/codebuddy_edit_hook.mjs"' },
] };
const DIRECTORY_LIMITS = { blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true };
const ISOLATED = ['--safe-mode', '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands',
  '--no-session-persistence', '--settings'];
const LENDING_SETTINGS = JSON.stringify({
  disableClaudeAiConnectors: true,
  enabledPlugins: {
    'cc-plugin-agents-md@builtin': false, 'cc-plugin-telemetry@builtin': false, 'cc-plugin-privacy@builtin': false,
    'cc-plugin-plugin-authoring@builtin': false, 'cc-plugin-verbs@builtin': false,
  },
  permissions: DIRECTORY_LIMITS,
  hooks: { PreToolUse: [{ matcher: 'Bash|PowerShell', hooks: [
    { type: 'command', command: '"/node" "/adapters/claude_lockdown_hook.mjs"', timeout: 5, onFailure: 'block' },
  ] }] },
});
const no_prompts = ['--permission-mode', 'default', '--permission-prompts', 'none', '--add-dir'];
const no_private = ['--disallowedTools', 'mcp__*', 'Read(//fixture/run/member/access.json)'];
const edits = paths => paths.map(path => 'Edit(/' + edit_pattern(path) + ')');
const edits_and_writes = paths => paths.flatMap(path => ['Edit(/' + path + '/**)', 'Write(/' + path + '/**)']);

function claude_expected(level, { cwd, service, external, library, offline, group, chat, extra }) {
  const prefix = [...stream, 'SESSION'];
  if (service) return { extra, memory: '1', args: [...prefix, ...ISOLATED,
    JSON.stringify({ disableClaudeAiConnectors: true, permissions: DIRECTORY_LIMITS }), ...no_prompts,
    MEMBER, DRAFT, SKILLS, '--allowedTools', 'Bash', 'PowerShell', 'WebFetch', 'WebSearch',
    'Edit(//fixture/draft/**)', 'Edit(//fixture/order/**)', 'Write(//fixture/order/**)', ...no_private,
    ...edits([MEMBER, SKILLS, ...project_skills(cwd)]), ...project_skills(cwd).map(path => 'Write(/' + edit_pattern(path) + ')')] };
  if (external) {
    const reads = library ? [MEMBER, LIBRARY, SKILLS] : [MEMBER, SKILLS];
    return { extra, memory: '1', args: [...prefix, ...ISOLATED, LENDING_SETTINGS, ...no_prompts, ...reads, DRAFT,
      '--allowedTools', ...(offline ? [] : web), ...shell_rules(REPO, ' *)'), ...edits_and_writes([DRAFT]),
      ...no_private, ...(offline ? web : []), ...edits_and_writes(reads)] };
  }
  const restricted = ['--settings', JSON.stringify({ hooks: { PreToolUse: [SHELL] } })];
  const mode = { read: restricted, write: restricted, auto: ['--permission-mode', 'auto'], full: ['--permission-mode', 'bypassPermissions'] };
  const protected_paths = level === 'full' ? [MEMBER, SKILLS, FILES] : [MEMBER, SKILLS, GLOBAL, FILES, ...project_skills(cwd)];
  return { extra, args: [...prefix,
    ...(chat ? ['--include-partial-messages', '--replay-user-messages'] : []),
    ...(chat && level === 'auto' ? ['--permission-prompts', 'host', '--permission-prompt-tool', 'stdio'] : []),
    ...(group ? ['--setting-sources', 'user'] : []), ...mode[level], '--add-dir', MEMBER, DRAFT, KNOWLEDGE, SKILLS,
    ...(level === 'full' ? [FILES, GLOBAL] : [GLOBAL, FILES]), REFS, OUT, '--allowedTools', ...web,
    ...shell_rules(['auto', 'full'].includes(level) ? [] : extra, ' *)'),
    ...edits([DRAFT, KNOWLEDGE, OUT]), ...(level === 'write' ? edits([cwd]) : []),
    '--disallowedTools', ...edits([...protected_paths, REFS]), ...(group ? edits([META]) : []),
    ...(level === 'read' ? edits([cwd]) : []), ...(group ? ['Edit(//fixture/empty/.agents)'] : []),
  ] };
}

const CODEX_OFFLINE = {
  name: 'PROFILE',
  mxc: { filesystem: { [DRAFT]: 'write' }, env: { SYSTEMROOT: 'SYSTEM', TEMP: DRAFT, TMP: DRAFT } },
  args: ['-c', 'windows.sandbox="mxc"', '-c', 'approval_policy="never"', '-c', 'web_search="disabled"',
    '-c', 'default_permissions="PROFILE"', '-c', 'permissions.PROFILE={filesystem={"/fixture/draft"="write"},network={enabled=false}}',
    '-c', 'shell_environment_policy={inherit="none",include_only=["SYSTEMROOT","TEMP","TMP"],set={"SYSTEMROOT"="SYSTEM","TEMP"="/fixture/draft","TMP"="/fixture/draft"}}'],
};
const CODEX_LIBRARY = {
  name: 'PROFILE', mxc: { ...CODEX_OFFLINE.mxc, filesystem: { [DRAFT]: 'write', [LIBRARY]: 'read' } },
  args: [...CODEX_OFFLINE.args.slice(0, 9),
    'permissions.PROFILE={filesystem={"/fixture/draft"="write","/fixture/library"="read"},network={enabled=false}}',
    ...CODEX_OFFLINE.args.slice(10)],
};

function codex_expected(level, { cwd, external, library, offline, group }, windows = true) {
  if (external) {
    if (!windows) return { status: 'not_sent', reason: '未通过借出检查，缺项为 MXC windows.sandbox。' };
    if (!offline) return { status: 'not_sent', reason: '未通过借出检查，缺项为 MXC web。' };
    return library ? CODEX_LIBRARY : CODEX_OFFLINE;
  }
  if (level === 'full') return { name: '', args: ['--dangerously-bypass-approvals-and-sandbox'] };
  const base = level === 'read' ? ':read-only' : ':workspace';
  const fs = '":root"="read","/fixture/refs"="read","/fixture/out"="write","/fixture/draft"="write","/fixture/knowledge"="write"'
    + (level === 'own' || windows ? '' : project_skills(cwd).map(path => ',"' + path + '"="read"').join(''))
    + (group && !windows ? ',"/fixture/empty/.agents"="read"' : '');
  return { name: 'PROFILE', args: ['-c', 'default_permissions="PROFILE"', '-c',
    'permissions.PROFILE={extends="' + base + '",filesystem={' + fs + '},network={enabled=true}}',
    ...(level === 'auto' ? ['-c', 'approval_policy="on-request"', '-c', 'approvals_reviewer="auto_review"'] : ['-c', 'approval_policy="never"']),
    ...(windows ? ['-c', 'shell_environment_policy.set.TEMP="/fixture/draft/tmp"', '-c', 'shell_environment_policy.set.TMP="/fixture/draft/tmp"'] : []),
    ...(group ? ['-c', 'project_doc_fallback_filenames=[]'] : []),
  ] };
}

const AGY_SETTINGS = '/fixture/run/agy-settings-d4f0bc5a29de06b510f9aa428f1eedba926012b591fef7a518e776a7c9bd1824.json';
const AGY_SKILLS = FIX + 'user/.gemini/config/skills';
const AGY_HOME = WORK + '/agy-home';
const WEB_HOOKS = { 'codiscuss-web-off': { PreToolUse: [{
  matcher: 'search_web|read_url_content|open_browser_url|read_browser_page|browser_.*', hooks: [
    { type: 'command', timeout: 5, command: "\"/node\" -e \"process.stdout.write(JSON.stringify({decision:'deny',reason:'Web access is disabled for this session.'}))\"" },
    { type: 'command', timeout: 5, command: "\"/node\" -e \"process.stdout.write(JSON.stringify({decision:'deny',reason:'Web tools are disabled for this session.'}))\"" },
  ],
}] } };
const agy_command = extra => "command(regex:^codiscuss(\\.cmd)?( --site [^ ;&|<>$`()\\r\\n]+)? ("
  + [...ROOM, ...extra].join('|') + ")( [^;&|<>$`()\\r\\n]*)?$)";
const agy_files = paths => paths.map(path => 'write_file(' + path + ')');

function agy_expected(level, { external, library, offline, cwd, group, extra }) {
  const sources = library ? [LIBRARY] : [];
  const dirs = [MEMBER, DRAFT, SKILLS, ...sources, REFS, OUT, ...(external ? [] : [KNOWLEDGE, AGY_SKILLS, FILES])];
  const unrestricted = level === 'full' && !external;
  const common = [FIX + 'run', SKILLS];
  const protections = external ? [FIX + 'user/.gemini', AGY_HOME + '/.gemini'] : [AGY_SKILLS, FIX + 'user/.gemini'];
  const allow = [agy_command(unrestricted ? [] : extra), ...agy_files(external ? [DRAFT, OUT] : [DRAFT, KNOWLEDGE, OUT]),
    ...(level === 'read' || external ? [] : agy_files([cwd])), ...(unrestricted ? ['command(*)', 'unsandboxed_command(*)'] : [])];
  const deny = [...agy_files([...common, ...(unrestricted ? [] : protections), ...(offline ? [WORK + '/.agents'] : []),
    ...(level === 'full' ? [] : project_skills(cwd)), ...(group ? [META] : []),
    ...(level === 'read' || external ? [cwd] : []), REFS, ...sources,
    ...(external ? [DRAFT + '/.agents', DRAFT + '/.gemini'] : [FILES])]), ...(unrestricted ? [] : ['mcp(*)']),
    ...(offline ? ['read_url(*)', 'execute_url(*)', 'download_url(*)', 'custom(tool:search_web)'] : [])];
  return { args: ['--output-format', 'stream-json', '--print-timeout', '0', ...(external ? ['--disable-slash-commands'] : []),
    ...dirs.flatMap(dir => ['--add-dir', dir]), '--mode', 'accept-edits', ...(unrestricted ? ['--dangerously-skip-permissions'] : []),
    '--project', 'outside-of-project', '--settings', AGY_SETTINGS, '-p', 'task'],
    settings: { permissions: { allow, deny } }, boundary: { host_context: external ? 'strip' : 'inherit', web: offline ? 'off' : 'on' },
    ...(external ? { home: AGY_HOME, profile: AGY_HOME } : {}), ...(offline ? { hooks: WEB_HOOKS } : {}) };
}

const buddy_edits = paths => paths.flatMap(path => ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'].map(tool => tool + '(' + edit_pattern(path) + ')'));
const writable = (level, { cwd, external }) => [DRAFT, ...(external ? [] : [KNOWLEDGE]), OUT, ...(level === 'write' ? [cwd] : [])];

function buddy_expected(level, scene) {
  const { cwd, external, library, offline, group, extra } = scene;
  const sources = library ? [LIBRARY] : [], files = external ? [] : [FILES];
  const dirs = [MEMBER, DRAFT, ...(external ? [] : [KNOWLEDGE]), ...sources, SKILLS, ...files, REFS, OUT];
  const denied = [MEMBER, SKILLS, ...files, REFS, ...sources];
  const auto_edit = { ...EDIT, hooks: EDIT.hooks.map(h => ({ ...h, command: h.command + ' --protected-only' })) };
  const mode = { auto: ['auto', '--settings', JSON.stringify({ hooks: { PreToolUse: [auto_edit] } })], full: ['bypassPermissions'] }[level] || [
    'default', '--settings', JSON.stringify({ hooks: { PreToolUse: [SHELL, EDIT] } }), '--allowedTools',
    ...(offline ? [] : web), ...shell_rules(extra, ':*)'), ...buddy_edits(writable(level, scene)),
    '--disallowedTools', ...buddy_edits(denied), ...(offline ? web : []),
  ];
  return { args: [...stream, SESSION, '--add-dir', ...dirs, '--permission-mode', ...mode],
    writable: writable(level, scene), protected: [...(group ? [META] : []), ...(level === 'full' ? [] : project_skills(cwd))], extra };
}

function pi_expected(level, { cwd, external, group, library, offline }) {
  const knowledge = external ? [] : [KNOWLEDGE], owned = [DRAFT, ...knowledge], files = external ? [] : [FILES];
  const resources = [SKILLS, GLOBAL, ...files], full = level === 'full', write = level === 'write';
  const confine = {
    full, service: FIX + 'service', owned,
    denied: [FIX + 'run', MEMBER, ...(full ? [] : [...project_skills(cwd), GLOBAL]), ...(group ? [META] : []), ...files, REFS],
    task_skills: [SKILLS], knowledge, private_files: [MEMBER + '/access.json', FIX + 'run/turn-pi-context.json'],
    service_readable: [...owned, MEMBER, ...resources], readable: [cwd, MEMBER, ...owned, ...resources, REFS, OUT],
    writable: [...owned, ...(write ? [cwd] : []), OUT],
  };
  const messages = ['read_room', 'read_messages', 'read_message'], online = ['web_search', 'web_fetch'];
  const tools = external
    ? [...messages, 'repo_list', 'repo_read', 'repo_grep', 'repo_pull', 'repo_rm', 'repo_status',
      ...(library ? ['lender_read', 'lender_glob', 'lender_grep'] : []), 'read', 'write', 'edit', ...(offline ? [] : online), 'submit_chat']
    : [...messages, 'read_execution', 'read_proposal', 'list_attachments', 'read_attachment', 'read_goal',
      'read', 'glob', 'grep', 'git', ...(write ? ['write', 'edit'] : []), ...online,
      ...(group ? ['channel_send', 'list_window_targets', 'create_task_room', 'post_task_room', 'report_to_private_window',
        'view_memory', 'append_memory', 'replace_memory'] : []), 'read_question', 'ask_question', 'read_events', 'submit_chat'];
  const args = ['pi', '--mode', 'rpc', ...(external ? [] : ['--skill', SKILLS]),
    '--no-themes', '--no-approve', '-e', '/adapters/api_pi_extension.mjs', '--session-dir', FIX + 'service/pi/sessions',
    ...(external ? ['--no-builtin-tools', '--no-extensions', '--no-skills', '--no-context-files', '--no-prompt-templates'] : []),
    '--session-id', 'SESSION', '--provider', 'codiscuss', '--model', 'fixture'];
  return { native: { skill_directories: [SKILLS], confine }, tools, no_web: Boolean(offline), args };
}

const grok_edits = (flag, paths) => paths.flatMap(path => [flag, 'Edit(' + edit_pattern(path) + ')']);
function grok_expected(level, scene) {
  const { cwd, extra, external } = scene;
  const mode = { auto: ['--permission-mode', 'auto', ...grok_edits('--deny', project_skills(cwd))], full: ['--sandbox', 'disabled', '--always-approve'] }[level] || [
    '--permission-mode', 'dontAsk', '--tools', 'Shell,Read,Grep,Write,StrReplace,WebSearch', '--no-subagents', '--deny', 'MCPTool',
    ...[...ROOM, ...extra].flatMap(command => [
      '--allow', 'Bash(codiscuss ' + command + ')', '--allow', 'Bash(codiscuss ' + command + ' *)',
      '--allow', 'Bash(codiscuss.cmd ' + command + ')', '--allow', 'Bash(codiscuss.cmd ' + command + ' *)',
    ]),
    ...grok_edits('--allow', writable(level, scene)), ...grok_edits('--deny', [MEMBER, SKILLS, ...(external ? [] : [FILES]), REFS,
      ...project_skills(cwd), ...(level === 'read' ? [cwd] : [])]),
  ];
  return { args: ['--no-leader', '--no-auto-update', ...mode, '-p', '--output-format', 'streaming-json', '--session-id', SESSION] };
}

function dsh_expected(level, scene) {
  const { cwd, extra, external } = scene;
  const mode = { read: 'read-only', write: 'workspace-write', full: 'danger-full-access' }[level];
  const files = ['--patch', MEMBER + '/deepseek-harness-credentials.yaml'];
  const patches = [[{ id: 'credentials', disabled: false }, { id: 'authorization', disabled: false }, { id: 'deepseek-account', disabled: false }]];
  if (level !== 'full') {
    files.push('--patch', MEMBER + '/turn-deepseek-harness-lockdown.yaml');
    const config = { cwd, writable: writable(level, scene), protected_dirs: [MEMBER, MEMBER, ...(external ? [] : [FILES]),
      REFS, ...project_skills(cwd)],
      ...(external ? {} : { knowledge: KNOWLEDGE }), skill_dirs: [SKILLS], extra_commands: extra };
    patches.push([{ id: 'tool-pwsh', disabled: true }, { id: 'tool-bash', disabled: true },
      { insert: [{ id: 'codiscuss-lockdown', name: '/adapters/deepseek_harness_lockdown.mjs', config }] },
      { id: 'headless-runner', inject: ['headlessStartup', 'codiscussLockdown'] }]);
  }
  return { args: ['--profile', 'headless', ...files, '--json', '--permission-mode', mode, '--approval-policy', 'never', '-'], patches };
}

const EXPECTED = {
  claude: claude_expected, codex_cli: codex_expected, antigravity_cli: agy_expected, codebuddy: buddy_expected,
  api: pi_expected, grok_cli: grok_expected, deepseek_harness: dsh_expected,
  doubao: (level, { cwd }) => ({ args: level === 'full'
    ? ['-C', cwd, '-p', '-', '--output-format', 'stream-json', '--dangerously-bypass-approvals-and-sandbox']
    : ['-C', cwd, '-p', '-', '--output-format', 'stream-json', 'acp', 'serve', '--permission-mode', 'default'] }),
  trae_cli: level => ({ args: level === 'full'
    ? ['exec', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--json',
      '-c', 'approval_policy="never"', '-c', 'sandbox_mode="danger-full-access"', '-']
    : ['exec', 'acp', 'serve', '-c', 'approval_policy="on-request"',
      '-c', `sandbox_mode="${level === 'write' ? 'workspace-write' : 'read-only'}"`, '-'] }),
};

// Complete declaration results. A warning in guarantees need not be a missing requirement.
const CONFINED = {
  reads: 'confined', writes: 'confined', shell: 'codiscuss_only', web: 'toggle_only', host_context: 'strip',
  secret_filter: false, fresh_session: true, env_whitelist: true, cleanup: 'full',
};
const UNRESTRICTED = {
  ...CONFINED, reads: 'unconfined', writes: 'unconfined', shell: 'unrestricted',
  web: 'uncontrolled', host_context: 'inherit', cleanup: 'none',
};
const CLI_WARNINGS = ['no_secret_filter', 'shell_codiscuss_only', 'web_no_ssrf_guard'];
const UNRESTRICTED_WARNINGS = ['reads_unconfined', 'no_secret_filter', 'writes_unconfined', 'shell_not_disabled', 'web_uncontrolled'];
const UNRESTRICTED_GAPS = ['reads_unconfined', 'writes_unconfined', 'shell_not_confined', 'web_uncontrolled', 'host_context_inherited'];
const FULL_ONLY = { lend: UNRESTRICTED, caveats: [...UNRESTRICTED_WARNINGS, 'cleanup_none'],
  missing: ['lockdown_unsupported', ...UNRESTRICTED_GAPS, 'cleanup_none'] };
const APP = {
  lend: { ...UNRESTRICTED, fresh_session: false, env_whitelist: false },
  caveats: [...UNRESTRICTED_WARNINGS, 'session_not_isolated', 'env_not_whitelisted', 'cleanup_none'],
  missing: ['lockdown_unsupported', ...UNRESTRICTED_GAPS, 'session_not_isolated', 'env_not_whitelisted', 'cleanup_none'],
  reason: '权限由 App 决定，接入程序无法逐次收窄',
};
const DECLARED = {
  codex: APP, antigravity: APP, grok_bot: APP,
  trae_app: { ...APP, restricted: { supported: false, version: '', chat_available: false, reason: 'TRAE CN 不支持此档位' } },
  claude: { lend: CONFINED, caveats: CLI_WARNINGS, missing: [], online: ['web_no_ssrf_guard'] },
  codex_cli: {
    lend: { ...CONFINED, reads: 'unconfined', shell: 'sandboxed', web: 'uncontrolled', host_context: 'inherit' },
    caveats: ['reads_unconfined', 'no_secret_filter', 'shell_not_disabled', 'web_uncontrolled'],
    missing: ['reads_unconfined', 'shell_not_confined', 'web_uncontrolled', 'host_context_inherited'],
  },
  antigravity_cli: { lend: { ...CONFINED, verified: false }, caveats: CLI_WARNINGS,
    missing: ['not_verified'], online: ['web_no_ssrf_guard', 'not_verified'] },
  codebuddy: { lend: { ...CONFINED, host_context: 'inherit' }, caveats: CLI_WARNINGS,
    missing: ['host_context_inherited'], online: ['web_no_ssrf_guard', 'host_context_inherited'] },
  api: { lend: { ...CONFINED, shell: 'none', web: 'controlled', secret_filter: true }, caveats: [], missing: [] },
  grok_cli: {
    lend: { ...UNRESTRICTED, shell: 'codiscuss_only', cleanup: 'partial' },
    caveats: ['reads_unconfined', 'no_secret_filter', 'writes_unconfined', 'shell_codiscuss_only', 'web_uncontrolled', 'cleanup_partial'],
    missing: ['lockdown_unsupported', 'reads_unconfined', 'writes_unconfined', 'web_uncontrolled', 'host_context_inherited', 'cleanup_partial'],
    reason: 'Grok 的工具规则无法强制文件只读',
  },
  deepseek_harness: {
    lend: { ...UNRESTRICTED, writes: 'confined', shell: 'codiscuss_only', cleanup: 'partial' },
    caveats: ['reads_unconfined', 'no_secret_filter', 'shell_codiscuss_only', 'web_uncontrolled', 'cleanup_partial'],
    missing: ['lockdown_unsupported', 'reads_unconfined', 'web_uncontrolled', 'host_context_inherited', 'cleanup_partial'],
    reason: 'DeepSeek Harness 的工具规则无法隔离本机文件读取',
    restricted: { supported: true, version: DSH_VERSION, verified_version: DSH_VERSION },
  },
  doubao: { ...FULL_ONLY, reason: '豆包 CLI 无法隔离本机文件读取' },
  trae_cli: { ...FULL_ONLY, reason: 'TRAE CLI 无法隔离本机文件读取' },
};

function read_support(adapter, config = {}) {
  const { allowed: supported, reason } = resolve_launch({ ...config, adapter }, launch_policy('guest'), config);
  return { supported, reason };
}

function installation_access(profile) {
  return resolve_launch(profile, launch_policy('member', { project_access: 'read' }), { report_access: true }).restricted_access;
}

function check_decisions(profile) {
  const { adapter } = profile;
  const { lend, caveats, missing, online = missing, reason = '', restricted = null } = DECLARED[adapter];
  const guarantees = { lend, caveats };
  assert.deepEqual(resolve_launch(profile).guarantees, guarantees);
  assert.deepEqual(read_support(adapter, profile), { supported: !reason, reason });
  assert.deepEqual(installation_access(profile), restricted);
  const allowed = { allowed: true, missing: [], reason: '', guarantees };
  assert.deepEqual(resolve_launch(profile), allowed);
  if (profile.project_access !== 'read') assert.deepEqual(resolve_launch(profile, launch_policy('member', profile)), allowed);
  assert.deepEqual(resolve_launch(profile, launch_policy('guest')), {
    allowed: !reason, missing: reason ? ['lockdown_unsupported'] : [], reason, guarantees,
  });
  for (const [web, gaps] of [['off', missing], ['on', online]]) {
    const requirement = launch_policy('lease', { widen: { web } });
    assert.deepEqual({ project_access: requirement.grant, boundary: requirement.ceiling }, { project_access: 'read', boundary: {
      reads: 'confined', writes: 'confined', shell: 'codiscuss_only', web, host_context: 'strip',
    } });
    assert.deepEqual(resolve_launch(profile, requirement), { allowed: !gaps.length, missing: gaps, reason, guarantees });
  }
}

for (const adapter of ['codex', 'antigravity', 'trae_app', 'grok_bot']) {
  test(adapter + ' app/bot access decisions', () => {
    check_decisions({ adapter, project_access: adapter === 'trae_app' ? 'full' : 'own' });
  });
}

for (const [adapter, levels] of Object.entries(LEVELS)) {
  test(adapter + ' declared tiers and access decisions', () => {
    assert.deepEqual(adapter_of(adapter).access_levels, levels);
    const paths = fixture(adapter, adapter);
    for (const project_access of levels) check_decisions({ adapter, project_access, executable: paths.executable });
  });
  const scenes = adapter === 'claude' ? [...SCENES, 'service'] : SCENES;
  test(adapter + ' / guest', async () => {
    if (!levels.includes('read')) {
      assert.deepEqual(resolve_launch({ adapter }, launch_policy('guest')).missing, ['lockdown_unsupported']);
      return;
    }
    const paths = fixture(adapter, adapter + '-guest');
    const { config, task } = inputs(adapter, 'read', 'guest', paths);
    const result = await launch(config, task, paths.home);
    assert.deepEqual(normalize(result, paths.base), EXPECTED[adapter]('read', EXPECTED_SCENES.member));
    if (adapter === 'codex_cli') {
      await check_codex_bridge(config, task, codex_expected('read', EXPECTED_SCENES.member, process.platform === 'win32'), paths.base);
    }
  });
  for (const level of levels) for (const scene of scenes) {
    test([adapter, level, scene].join(' / '), async () => {
      const paths = fixture(adapter, [adapter, level, scene].join('-'));
      const { config, task } = inputs(adapter, level, scene, paths);
      const result = await launch(config, task, paths.home);
      assert.deepEqual(normalize(result, paths.base), EXPECTED[adapter](level, EXPECTED_SCENES[scene]));
      if (adapter === 'codex_cli') {
        const posix = codex_launch(config, task, 'linux');
        assert.deepEqual(normalize(posix, paths.base), codex_expected(level, EXPECTED_SCENES[scene], false));
        await check_codex_bridge(config, task, codex_expected(level, EXPECTED_SCENES[scene], process.platform === 'win32'), paths.base);
      }
    });
  }
}

test('Claude service room denies first creation of absent project settings and skills', async () => {
  const paths = fixture('claude', 'service-missing');
  const { config, task } = inputs('claude', 'write', 'service', paths);
  task.extra_directories = [];
  assert.equal(existsSync(join(config.cwd, '.claude')), false);
  assert.equal(existsSync(join(config.cwd, '.agents')), false);
  const { args } = normalize(await claude_launch(config, task, paths.home), paths.base);
  const denied = args.slice(args.indexOf('--disallowedTools') + 1);
  for (const tool of ['Edit', 'Write']) {
    assert.ok(denied.includes(tool + '(//fixture/order/.claude/settings.local.json)'));
    assert.ok(denied.includes(tool + '(//fixture/order/.agents/skills/**)'));
    assert.ok(!denied.includes(tool + '(//fixture/order/**)'));
  }
});

for (const [adapter, equivalent] of [['claude', 'auto'], ['codex_cli', 'own']]) {
  test(adapter + ' / own / member', async () => {
    const paths = fixture(adapter, adapter + '-own');
    const { config, task } = inputs(adapter, 'own', 'member', paths);
    const result = await launch(config, task, paths.home);
    assert.deepEqual(normalize(result, paths.base), EXPECTED[adapter](equivalent, EXPECTED_SCENES.member));
    if (adapter === 'codex_cli') {
      assert.deepEqual(normalize(codex_launch(config, task, 'linux'), paths.base), codex_expected('own', EXPECTED_SCENES.member, false));
      await check_codex_bridge(config, task, codex_expected('own', EXPECTED_SCENES.member, process.platform === 'win32'), paths.base);
    }
  });
}

for (const level of [...FOUR, 'own']) for (const scene of ['member', 'external_off']) {
  test(['codex_cli', level, scene, 'no desktop'].join(' / '), async t => {
    process.env.CODISCUSS_NO_DESKTOP = '1';
    t.after(() => { process.env.CODISCUSS_NO_DESKTOP = ENVIRONMENT.CODISCUSS_NO_DESKTOP; });
    const paths = fixture('codex_cli', ['hosted', level, scene].join('-'));
    const { config, task } = inputs('codex_cli', level, scene, paths);
    const expected = scene === 'member' ? codex_expected('full', EXPECTED_SCENES.member)
      : { status: 'not_sent', reason: '未通过借出检查，缺项为 MXC windows.sandbox。' };
    assert.deepEqual(codex_launch(config, task, 'win32'), expected);
    await check_codex_bridge(config, task, expected, paths.base);
  });
}

test('restricted runs with an existing session, a separate Windows account or no desktop', () => {
  const bound = '托管的已有会话沿用它自己的权限，无法收窄';
  const dpapi = 'Windows 沙箱使用独立系统账号，无法读取当前账号加密保存的外部房间密钥';
  const desktop = '当前运行环境未启用文件沙箱';
  for (const [adapter, settings] of [['claude', { project_access: 'own' }], ['antigravity_cli', { session_id: SESSION }]]) {
    assert.deepEqual(read_support(adapter, settings), { supported: false, reason: bound });
    assert.deepEqual(resolve_launch({ adapter, ...settings }, launch_policy('guest')).missing, ['bound_session']);
  }
  const profile = { adapter: 'codex_cli' }, windows = { platform: 'win32', dpapi_current_user: true };
  assert.deepEqual(read_support('codex_cli', windows), { supported: false, reason: dpapi });
  assert.deepEqual(resolve_launch(profile, launch_policy('lease'), windows).missing,
    ['dpapi_current_user', ...DECLARED.codex_cli.missing]);
  const hosted = { no_desktop: true };
  const guarantees = { lend: { ...UNRESTRICTED, cleanup: 'full' }, caveats: UNRESTRICTED_WARNINGS };
  assert.deepEqual(resolve_launch(profile, {}, hosted).guarantees, guarantees);
  assert.deepEqual(resolve_launch(profile, launch_policy('lease'), hosted), {
    allowed: false, missing: ['no_desktop', ...UNRESTRICTED_GAPS], reason: desktop, guarantees,
  });
});

test('DeepSeek Harness restricted access with an unknown, older or newer unverified version', () => {
  const { executable, base } = fixture('deepseek_harness', 'dsh-version');
  writeFileSync(join(base, 'dsh/package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '' }));
  const unknown_tpl = '无法识别本机 DeepSeek Harness 版本，共议已验证 {verified} 的只读和可写档。请手动切到全放开档或更新共议。';
  assert.deepEqual(installation_access({ adapter: 'deepseek_harness', executable }), {
    supported: false, version: '', verified_version: DSH_VERSION,
    reason: unknown_tpl.replace('{verified}', DSH_VERSION),
    reason_text: { template: unknown_tpl, params: { version: '', verified: DSH_VERSION } },
  });

  writeFileSync(join(base, 'dsh/package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.1' }));
  const old_tpl = '本机 DeepSeek Harness 版本 {version} 低于最低支持版本 {minimum}（已验证 {verified}），只读和可写档不可用。请升级软件或手动切到全放开档。';
  assert.deepEqual(installation_access({ adapter: 'deepseek_harness', executable }), {
    supported: false, version: '0.2.1', verified_version: DSH_VERSION,
    reason: old_tpl.replace('{version}', '0.2.1').replace('{minimum}', '0.2.2-rc.3').replace('{verified}', DSH_VERSION),
    reason_text: { template: old_tpl, params: { version: '0.2.1', minimum: '0.2.2-rc.3', verified: DSH_VERSION } },
  });

  writeFileSync(join(base, 'dsh/package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.4.0' }));
  const newer_tpl = '当前 {software} 版本 {version} 高于共议已验证版本 {verified}，可继续使用但不保证功能完整。';
  assert.deepEqual(installation_access({ adapter: 'deepseek_harness', executable }), {
    supported: true, unverified: true, version: '0.4.0', verified_version: DSH_VERSION,
    warning: newer_tpl.replace('{software}', 'DeepSeek Harness').replace('{version}', '0.4.0').replace('{verified}', DSH_VERSION),
    warning_text: { template: newer_tpl, params: { software: 'DeepSeek Harness', version: '0.4.0', verified: DSH_VERSION } },
  });
});

test('codex_cli on win32 locks only existing reserved paths and skips missing files/dirs', async () => {
  const paths = fixture('codex_cli', 'codex-win32-existing-only');
  const { config, task } = inputs('codex_cli', 'write', 'member', paths);
  const existingFile = join(config.cwd, '.codex', 'config.toml');
  const existingDir = join(config.cwd, '.claude', 'skills');
  mkdirSync(join(config.cwd, '.codex'), { recursive: true });
  writeFileSync(existingFile, 'model = "gpt-6.3-astra"\n');
  mkdirSync(existingDir, { recursive: true });
  const result = await launch(config, { ...task, platform: 'win32' }, paths.home);
  const permArg = result.args.find(a => a.startsWith('permissions.'));
  assert.ok(permArg, 'expected permissions profile arg');
  const norm = p => p.replaceAll('\\', '/');
  assert.ok(permArg.includes(`${JSON.stringify(norm(existingFile))}="read"`), 'existing .codex/config.toml should be locked');
  assert.ok(permArg.includes(`${JSON.stringify(norm(existingDir))}="read"`), 'existing .claude/skills should be locked');
  assert.ok(!permArg.includes('.codex/hooks.json'), 'missing .codex/hooks.json must be skipped on win32');
  assert.ok(!permArg.includes('.claude/settings.local.json'), 'missing .claude/settings.local.json must be skipped on win32');
});
