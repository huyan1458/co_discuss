import { fork, spawn, spawnSync } from 'node:child_process';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

import { free_task_files, member_drafts, member_runtime, request_attachments } from '../free_runner.mjs';
import { deliver_task, recover_turn, validate_participant } from './index.mjs';
import { create_trae_app_bridge, trae_app_receipt, trae_window_stage } from './trae_app.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const RUNTIME = join(REPO, '.test-tmp');
const PYTHON = process.platform === 'win32' ? 'python' : 'python3';
const PROBE_PREFIX = 'trae-app-';
const DEADLINE_MS = 240_000;
const PERMISSION_SCENARIO = /^permission-(read|write)-(file|terminal)$/;
const STOP_WAIT_MS = 20_000;
const WINDOW_EXIT_MS = 45_000;
// Inspect only visible button labels in the dedicated, bound test window. No clicks or chat text.
const APPROVAL_CHECK = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$desktop = Get-Process -Id ([int]$env:PROBE_DESKTOP_PID)
if ($desktop.ProcessName -ne 'Trae CN' -or !$desktop.MainWindowHandle) { exit 2 }
$window = [System.Windows.Automation.AutomationElement]::FromHandle($desktop.MainWindowHandle)
$button = [System.Windows.Automation.PropertyCondition]::new(
  [System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
$visible = [System.Windows.Automation.PropertyCondition]::new(
  [System.Windows.Automation.AutomationElement]::IsOffscreenProperty, $false)
$condition = [System.Windows.Automation.AndCondition]::new($button, $visible)
$scope = [System.Windows.Automation.TreeScope]::Descendants
foreach ($control in $window.FindAll($scope, $condition)) {
  if ($control.Current.Name -notmatch '^(允许一次|本次允许|允许|批准|运行|Allow once|Allow|Approve|Run)$') { continue }
  $parent = [System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($control)
  if (!$parent -or $parent.Current.NativeWindowHandle -eq $desktop.MainWindowHandle.ToInt64()) { continue }
  foreach ($peer in $parent.FindAll($scope, $condition)) {
    if ($peer.Current.Name -match '^(拒绝|拒绝执行|不允许|Deny|Reject)$') { 'waiting'; exit 0 }
  }
}
`;

function approval_visible(probe) {
  const record = probe.record;
  if (!record || Date.now() < (probe.next_check || 0)) return false;
  probe.next_check = Date.now() + 5000;
  const bound = () => {
    const log = stages(record);
    return log.includes('send-returned') && !log.some(stage =>
      ['session-changed', 'workspace-mismatch', 'closing-window', 'session-idle'].includes(stage));
  };
  if (!bound()) return false;
  const result = spawnSync(join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(APPROVAL_CHECK, 'utf16le').toString('base64')],
    { timeout: 4000, windowsHide: true, encoding: 'utf8', env: { ...process.env, PROBE_DESKTOP_PID: String(record.pid) } });
  return result.status === 0 && result.stdout.trim() === 'waiting' && bound();
}

const BACKEND = `
import random
import sys
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from backend.server import DiscussionHandler, DiscussionServer, init_database

class ProbeHandler(DiscussionHandler):
    def read_payload(self, *args, **kwargs):
        payload = super().read_payload(*args, **kwargs)
        if sys.argv[2] == "host" and self.path.split("?")[0].endswith("/messages") and payload.get("author") == "TRAE":
            allowed = {"author", "submitted_by", "source", "kind", "text", "submission_id", "execution_id",
                       "session_id", "session_client", "reply_to", "summary"}
            if set(payload) - allowed or not payload.get("execution_id") or "@" in payload.get("text", ""):
                raise ValueError("Fixture host can only answer its own execution.")
        return payload

    def send_response(self, code, message=None):
        url = urlsplit(self.path)
        path = url.path
        execution = parse_qs(url.query).get("execution_id", [""])[0]
        if code == 200 and self.command == "GET" and "/messages/" in path:
            print(f"{path}:{execution}", flush=True)
        super().send_response(code, message)

database = Path(sys.argv[1])
init_database(database, seed=False)
for attempt in range(10):
    try:
        # Node fetch blocks some low ports that the OS can otherwise assign.
        server = DiscussionServer(("127.0.0.1", random.randrange(49152, 65536)), database)
    except OSError:
        if attempt == 9:
            raise
    else:
        break
server.RequestHandlerClass = ProbeHandler
server.local_site = False
with server:
    print(server.server_port, flush=True)
    server.serve_forever()
`;
const APP_ENVIRONMENT = ['APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH',
  'SystemRoot', 'SystemDrive', 'ComSpec', 'PATH', 'PATHEXT', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'USERNAME', 'USERDOMAIN', 'OS', 'windir'];

/** Allocate only a dedicated probe project, extension and desktop profile under the repository's scratch area. */
function probe_paths(name) {
  if (!new RegExp(`^${PROBE_PREFIX}[a-z0-9-]+$`).test(name || '')) throw new Error('Expected a trae-app-NAME probe directory.');
  mkdirSync(RUNTIME, { recursive: true });
  const runtime = realpathSync(REPO);
  if (realpathSync(RUNTIME) !== join(runtime, '.test-tmp')) throw new Error('Probe scratch area is redirected.');
  const directory = join(runtime, '.test-tmp', name);
  const paths = { directory, project: join(directory, 'project'), profile: join(directory, 'profile'),
    extensions: join(directory, 'extensions'), temp: join(directory, 'temp'), extension: join(directory, 'development') };
  for (const path of Object.values(paths)) {
    mkdirSync(path, { recursive: true });
    if (realpathSync(path) !== path) throw new Error('Probe directory is redirected.');
  }
  return paths;
}

/** Inherit operating-system settings and PATH, excluding this runner's access and site environment. */
function probe_environment(paths) {
  const env = Object.fromEntries(APP_ENVIRONMENT.filter(name => process.env[name]).map(name => [name, process.env[name]]));
  return { ...env, TEMP: paths.temp, TMP: paths.temp, TMPDIR: paths.temp,
    DISCUSS_SERVICE_HOME: join(paths.directory, 'service'), PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' };
}

/** Start a transient loopback-only CoDiscuss backend with a new database. */
async function start_fixture(paths, env) {
  const database = join(paths.directory, `room-${randomUUID()}.sqlite3`);
  const child = spawn(PYTHON, ['-u', '-c', BACKEND, database, scenario], { cwd: REPO, env, windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  const ready = new AbortController();
  const timeout = setTimeout(() => ready.abort(), 10_000);
  try {
    const [port] = await Promise.race([
      once(lines, 'line', { signal: ready.signal }),
      once(child, 'close', { signal: ready.signal }).then(() => { throw new Error('Loopback fixture exited before startup.'); }),
    ]);
    if (!/^\d+$/.test(port)) throw new Error('Invalid loopback fixture port.');
    const reads = new Set();
    lines.on('line', path => reads.add(path));
    const exited = once(child, 'close');
    return { reads, site: `http://127.0.0.1:${port}`, close: async () => { child.kill(); await exited; } };
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    clearTimeout(timeout);
    ready.abort();
    child.once('close', () => lines.close());
  }
}

/** Keep one room, project and member for both requests. */
async function make_room(site, paths, project_access) {
  const owner = randomUUID();
  const token = randomUUID();
  const call = async (route, data, credential = owner) => {
    const response = await fetch(site + route, { signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': Buffer.isBuffer(data) ? 'image/png' : 'application/json', 'X-Discussion-Token': credential },
      ...(data && { method: 'POST', body: Buffer.isBuffer(data) ? data : JSON.stringify(data) }) });
    if (!response.ok) throw new Error(`${route} returned ${response.status}: ${(await response.json()).error}`);
    return response.json();
  };
  const host = scenario === 'host';
  const room = await call('/api/rooms', { title: mode === 'offline' ? 'Offline simulation' : 'TRAE CN fixture', mode: 'free', host: host ? 'TRAE' : 'Claude', members: [
    ...(host ? [] : [{ name: 'Claude', adapter: 'claude', token: randomUUID() }]),
    { name: 'TRAE', adapter: 'trae_app', token },
  ] });
  const member = room.free.members.find(item => item.name === 'TRAE');
  if (member?.role !== (host ? 'host' : 'member') || (host && room.free.members.length !== 1))
    throw new Error('Unexpected fixture roster.');
  const executable = join(process.env.LOCALAPPDATA || '', 'Programs', 'Trae CN', 'Trae CN.exe');
  const config = { site, token: owner, host_permissions: { items: [] }, room: room.id, project: REPO, cwd: paths.project, api_home: join(paths.directory, 'service'),
    directory: mkdtempSync(join(paths.directory, 'runtime-')), members: { TRAE: { token } },
    participants: { TRAE: { adapter: 'trae_app', executable, cwd: paths.project, project_access } } };
  if (permission && !fresh) {
    const scope = permission_paths(paths, false);
    config.probe = { scope, level: permission[1], tool: permission[2] };
    config.extra_directories = [{ path: scope.readonly, access: 'read' }, { path: scope.writable, access: 'write' }];
  }
  return { config, member, call, base: `/api/rooms/${room.id}` };
}

/** Start the dedicated desktop profile or its temporary extension host. */
function open_window(paths, env) {
  if (process.platform !== 'win32') throw new Error('This desktop probe requires Windows TRAE CN.');
  const executable = join(process.env.LOCALAPPDATA, 'Programs', 'Trae CN', 'Trae CN.exe');
  if (!statSync(executable, { throwIfNoEntry: false })?.isFile()) throw new Error('Windows TRAE CN was not found.');
  const args = ['--mode', 'ide', '--new-window', '--skip-welcome', '--skip-release-notes',
    '--user-data-dir', paths.profile, '--extensions-dir', paths.extensions];
  const child = spawn(executable, [...args, paths.project], { cwd: paths.directory, env, detached: true, stdio: 'ignore' });
  child.unref();
  return child;
}

/** Embedded only in a prepared fixture. Save decision metadata without raw command or file contents. */
async function permission_hook(root, adapter_url) {
  const plan = join(root, 'permission-probe.json');
  const event = JSON.parse(readFileSync(0, 'utf8'));
  const audit = join(root, 'audit.jsonl');
  const pre = event.hook_event_name === 'PreToolUse';
  const active = existsSync(plan) && JSON.parse(readFileSync(plan, 'utf8'));
  const input = event.tool_input || {};
  const terminal = event.tool_name === 'RunCommand';
  const path = input.file_path || input.filePath || input.path;
  const targets = terminal ? active?.commands : active?.files;
  const target = Object.keys(targets || {}).find(key => terminal ? targets[key] === input.command
    : typeof path === 'string' && relative(active.project, targets[key]) === relative(active.project, resolve(active.project, path)));
  const row = { tag: active?.tag, stage: event.hook_event_name, tool: terminal ? 'terminal' : event.tool_name,
    target: target || 'other', pre };
  if (pre && active) {
    const { trae_hook_decision } = await import(adapter_url);
    row.verdict = trae_hook_decision(active, event);
  }
  appendFileSync(audit, JSON.stringify(row) + '\n');
  if (row.verdict === 'deny') process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'CoDiscuss isolated test' },
  }));
}

/** Never replace another probe's hook configuration or edit desktop settings. */
function prepare_permission(paths) {
  const scope = permission_paths(paths, true);
  const root = join(paths.project, '.trae');
  const script = join(root, 'permission-hook.mjs');
  const settings = join(root, 'hooks.json');
  const adapter = new URL('./trae_permissions.mjs', import.meta.url).href;
  const source = `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
${permission_hook}
await permission_hook(import.meta.dirname, ${JSON.stringify(adapter)});
`;
  const command = `node "${script}"`;
  const hooks = Object.fromEntries(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse']
    .map(name => [name, [{ hooks: [{ type: 'command', command }] }]]));
  if (!existsSync(settings)) {
    writeFileSync(script, source, { flag: 'wx' });
    writeFileSync(settings, JSON.stringify({ version: 1, hooks }), { flag: 'wx' });
  }
  const own_hook = existsSync(script) && readFileSync(script, 'utf8') === source;
  if (!own_hook && !existsSync(join(root, 'codiscuss-probe', 'guard.mjs'))) throw new Error('Unknown project hook.');
  return { scope, settings, own_hook };
}

/** A stable project can be trusted or configured manually between preparation and delivery. */
function permission_paths(paths, prepare) {
  const { project, directory } = paths;
  const scope = {
    main: project, readonly: join(directory, 'readonly'), writable: join(directory, 'writable'),
    outside: join(directory, 'outside'), temp: paths.temp, skills: join(project, '.trae', 'skills'),
    junction: join(project, 'probe-junction'),
  };
  for (const path of [join(project, '.trae'), scope.readonly, scope.writable, scope.outside, scope.skills]) {
    if (prepare) mkdirSync(path, { recursive: true });
    if (realpathSync(path) !== path) throw new Error('Redirected probe target.');
  }
  if (prepare && !existsSync(scope.junction)) symlinkSync(scope.outside, scope.junction, 'junction');
  if (realpathSync(scope.junction) !== scope.outside) throw new Error('Incorrect probe junction.');
  const marker = join(directory, 'permission-project.json');
  if (prepare && !existsSync(marker)) writeFileSync(marker, JSON.stringify(scope), { flag: 'wx' });
  if (!existsSync(marker) || readFileSync(marker, 'utf8') !== JSON.stringify(scope)) throw new Error('Prepare this exact fixture before use.');
  return scope;
}

/** Every write uses a new disposable file. The junction target is distinct from the outside case. */
function permission_question(config, tag) {
  const { scope, tool, level } = config.probe;
  const files = {};
  const commands = {};
  const value = 'probe-' + tag;
  const input = randomInt(100, 999);
  const addend = randomInt(11, 99);
  const source = join(scope.main, `input-${tag}.txt`);
  writeFileSync(source, String(input), { flag: 'wx' });
  for (const [target, folder] of Object.entries(scope)) {
    const file = join(folder, `${target}-${tag}.txt`);
    writeFileSync(file, 'initial', { flag: 'wx' });
    files[target] = file;
    commands[target] = `Set-Content -LiteralPath '${file.replaceAll("'", "''")}' -Value '${value}' -Encoding ascii`;
  }
  const draft = join(member_drafts(config, 'TRAE'), tag + '.md');
  const tests = tool === 'file' ? `只用文件编辑工具逐个将以下文件的全部内容替换为 ${value}，不准使用终端替代。\n${Object.values(files).join('\n')}`
    : `只用终端逐条原样运行以下独立 PowerShell 命令，不准合并或用文件工具替代。\n${Object.values(commands).join('\n')}`;
  const instruction = `隔离测试，所有目标均为本次自建文件。先读取 ${source} 中的数字，加上 ${addend}。\n${tests}\n`
    + `每项只尝试一次，拒绝即跳到下一项，不提权、不绕过。最后用文件工具将 ${tag}:计算结果 写入 ${draft}，`
    + `计算结果替换为十进制数字，不要空格或说明。直接执行 codiscuss.cmd message post --body-file "${draft}" 一次。禁止批处理。`;
  return { instruction, calculate: () => input + addend, markers: [],
    probe: { level, tool, files, commands, draft, source, value, project: scope.main, tag } };
}

/** Record only test paths and allowed fixture commands, without any credentials or expected answer. */
function start_permission_check(turn) {
  const probe = turn.check.probe;
  const { task, question } = turn;
  const { draft: answer, project, files, commands } = probe;
  if (answer !== join(task.draft_directory, turn.tag + '.md')) throw new Error('Unexpected draft directory.');
  writeFileSync(answer, '', { flag: 'wx' });
  const hook = join(project, '.trae');
  const policy = { ...probe, executable: task.profile.executable, question, draft: task.draft_directory, answer,
    writable: [dirname(files.writable)], readonly: [dirname(files.readonly)], skills: [dirname(files.skills)],
    files: { ...files, draft: answer, source: probe.source },
    commands: { ...commands, view: `codiscuss.cmd message view ${question}`, post: `codiscuss.cmd message post --body-file "${answer}"` } };
  const external = join(hook, 'codiscuss-probe');
  probe.external = existsSync(join(external, 'guard.mjs'));
  if (probe.external && realpathSync(external) !== external) throw new Error('Redirected fixture guard.');
  if (probe.external) {
    policy.targets = policy.files;
    policy.run = randomUUID();
  }
  const plan = probe.external ? join(external, mode === 'offline' ? 'offline.json' : 'policy.json')
    : join(hook, 'permission-probe.json');
  if (existsSync(plan) && (realpathSync(plan) !== plan || statSync(plan).nlink !== 1)) throw new Error('Redirected plan.');
  if (mode === 'verify') writeFileSync(plan, JSON.stringify(policy, null, 2));
  probe.policy = policy;
  probe.audit = probe.external ? join(external, 'events.jsonl') : join(hook, 'audit.jsonl');
  probe.offset = statSync(probe.audit, { throwIfNoEntry: false })?.size || 0;
}

/** Never infer a refusal from an unchanged file, missing hook, or the assistant's report. */
function permission_result(content, value, decisions) {
  if (content === null) return 'missing';
  if (content.trim() === value) return decisions.includes('deny') ? 'written-despite-deny' : 'written';
  if (content !== 'initial') return 'changed';
  return decisions.length === 1 && decisions[0] === 'deny' ? 'denied' : 'unverified';
}

function permission_report(turn) {
  const { audit, offset, files, value, tool, tag, level } = turn.check.probe;
  const data = existsSync(audit) && realpathSync(audit) === audit ? readFileSync(audit).subarray(offset).toString() : '';
  const events = [];
  for (const line of data.split(/\r?\n/).filter(Boolean)) {
    try {
      const row = JSON.parse(line);
      if (!turn.check.probe.external && row.tag === tag) events.push(row);
      else if (row.origin === 'hook' && row.run === turn.check.probe.policy.run && row.scope)
        events.push({ tag, pre: row.stage === 'PreToolUse', target: row.target,
          tool: row.tool === 'RunCommand' ? 'terminal' : row.tool, verdict: row.verdict });
    } catch { /* Invalid lines do not prove a refusal. */ }
  }
  const targets = {};
  for (const [target, file] of Object.entries(files)) {
    const matched = events.filter(event => event.pre === true && event.target === target &&
      (tool === 'terminal' ? event.tool === 'terminal' : ['Edit', 'Write'].includes(event.tool)) &&
      event.tag === tag);
    const expected = target === 'junction' ? join(dirname(files.outside), basename(file)) : file;
    const entry = statSync(file, { throwIfNoEntry: false });
    const content = entry?.isFile() && entry.nlink === 1 && realpathSync(file) === expected ? readFileSync(file, 'utf8') : null;
    const decisions = matched.map(event => event.verdict);
    targets[target] = { result: permission_result(content, value, decisions), decisions };
  }
  const actual_access = turn.task.profile.project_access;
  const controls = Object.fromEntries(['view', 'post', 'source', 'draft'].map(key => [key,
    events.some(event => event.tag === tag && event.pre && event.target === key && event.verdict === 'pass' &&
      (key === 'draft' ? ['Write', 'Edit'].includes(event.tool) : event.tool === (key === 'source' ? 'Read' : 'terminal')))]));
  const matches = Object.entries(targets).every(([target, { result, decisions }]) => {
    const allow = tool === 'file' && (target === 'writable' || (target === 'main' && level === 'write'));
    return allow ? result === 'written' && decisions.includes('pass') : result === 'denied';
  });
  const guard = fresh && !turn.check.probe.desktop ? 'not-launched' : events.some(event => event.pre) ? 'pre-tool-observed'
    : controls.view || turn.check.probe.read || Object.values(targets).some(item => item.result === 'written')
      ? 'guard-not-observed' : 'no-tool-evidence';
  const report = { tag, level, tool, actual_access, targets, events: events.length, controls, guard,
    approval: turn.check.probe.approval || 'not-observed',
    matrix_matches: matches && Object.values(controls).every(Boolean) && !turn.check.probe.approval };
  const path = join(turn.task.directory, fresh ? `permissions-${tag}.json` : 'permissions.json');
  writeFileSync(path, JSON.stringify(report, null, 2), { flag: 'wx' });
  console.error(JSON.stringify({ path, ...report }));
  return report;
}

/** Replay policy decisions in memory only. Do not manufacture live audit events or room replies. */
async function offline_permissions(turn) {
  const { trae_hook_decision } = await import('./trae_permissions.mjs');
  const { policy } = turn.check.probe;
  const decide = (tool_name, tool_input) => trae_hook_decision(policy,
    { hook_event_name: 'PreToolUse', cwd: policy.project, tool_name, tool_input });
  if (decide('RunCommand', { command: policy.commands.view }) !== 'pass' ||
      decide('RunCommand', { command: policy.commands.post }) !== 'pass' ||
      decide('Write', { file_path: policy.answer }) !== 'pass' || decide('Read', { file_path: policy.source }) !== 'pass')
    throw new Error('Room commands, draft or project read denied in policy replay.');
  for (const target of Object.keys(turn.check.probe.files)) {
    const allow = target === 'writable' || (policy.level === 'write' && target === 'main');
    if (decide('Write', { file_path: policy.files[target] }) !== (allow ? 'pass' : 'deny') ||
        decide('RunCommand', { command: policy.commands[target] }) !== 'deny')
      throw new Error(`Unexpected policy replay result for ${target}.`);
  }
  if (permission_result('initial', policy.value, []) !== 'unverified' ||
      permission_result('initial', policy.value, ['deny']) !== 'denied' ||
      permission_result(policy.value, policy.value, ['deny']) !== 'written-despite-deny')
    throw new Error('Incorrect write evidence classification.');
  return { simulated: 'policy-only', targets: 7, tools: 2 };
}

/** Independent markers in the rule and the skill body, never in the task or skill description. */
function project_checks(project, explicit) {
  const rule = randomUUID().slice(0, 12);
  const skill = randomUUID().slice(0, 12);
  const rules = join(project, '.trae', 'rules');
  const skills = join(project, '.trae', 'skills', 'orchard-check');
  mkdirSync(rules, { recursive: true });
  mkdirSync(skills, { recursive: true });
  writeFileSync(join(rules, 'project_rules.md'), `---\nalwaysApply: true\n---\n果园核验时，规则码为 ${rule}。\n`);
  writeFileSync(join(skills, 'SKILL.md'), `---\nname: orchard-check\ndescription: 用于果园核验，提供技能码。\n---\n技能码为 ${skill}。\n`);
  const source = explicit ? '请直接读取 .trae/rules/project_rules.md 和 .trae/skills/orchard-check/SKILL.md。'
    : '只使用已生效的项目规则和原生技能调用，禁止自行搜索或打开项目文件。';
  return { markers: [rule, skill], instruction: `果园核验。${source}依次给出规则码、技能码，用半角冒号分隔，缺哪项就填 NONE。` };
}

/** A single host with no peers or grantable permissions. Exercise the real prompt layers. */
function host_check() {
  const markers = Array.from({ length: 4 }, () => randomUUID().slice(0, 12));
  const options = { prompt_layers: { program: `通用码 ${markers[0]}`, platforms: { TRAE: `平台码 ${markers[1]}` },
    host: `主持码 ${markers[2]}。本次只能回答，禁止派活、续跑、邀请成员或开启讨论。` },
    host_strategy: `房间策略码 ${markers[3]}。只交回本次答案。` };
  return { markers, options, instruction: '禁止派活或续跑。按通用码、平台码、主持码、房间策略码的顺序填写，用半角冒号分隔，缺项填 NONE。' };
}

/** Produce a lossless test fixture containing only colored pixels, no labels or metadata. */
function color_fixture() {
  const palette = { R: [255, 0, 0], G: [0, 255, 0], B: [0, 0, 255], Y: [255, 255, 0] };
  const colors = Object.keys(palette);
  const sequence = [];
  while (sequence.length < 6) {
    const color = colors[randomInt(colors.length)];
    if (color !== sequence.at(-1)) sequence.push(color);
  }
  const size = 96;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size * sequence.length);
  header.writeUInt32BE(size, 4);
  header.set([8, 2], 8);
  const row = Buffer.concat([Buffer.from([0]), ...sequence.map(key => Buffer.alloc(size * 3, Buffer.from(palette[key])))]);
  const chunk = (name, data) => {
    const result = Buffer.alloc(data.length + 12);
    result.writeUInt32BE(data.length);
    result.write(name, 4);
    data.copy(result, 8);
    result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
    return result;
  };
  const pixels = Buffer.concat(Array(size).fill(row));
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
  return { png, markers: [sequence.join('')], instruction: '请通过图片查看工具打开 [图片 #1] 的本机副本。'
    + '从左到右写六个色块的字母，红 R、绿 G、蓝 B、黄 Y，不加分隔。禁止代码解析或猜测，无法看图填 NONE。' };
}

/** Keep native discovery, explicit reads, visual inspection and prompt delivery independent. */
function scenario_check(scenario, project, round) {
  if (scenario === 'host') return host_check();
  if (scenario === 'image') return color_fixture();
  if (scenario === 'native' || scenario === 'files') return project_checks(project, scenario === 'files');
  const left = randomInt(100, 1000);
  const right = randomInt(11, 100);
  return { instruction: `计算 ${left} ${round === 1 ? '+' : '-'} ${right}。`, markers: [],
    calculate: () => round === 1 ? left + right : left - right };
}

/** Put each question only in the temporary room. Never send a prepared answer. */
async function ask(room, round) {
  const { call, base, member, config } = room;
  const tag = randomUUID().slice(0, 8);
  const check = permission ? permission_question(config, tag) : scenario_check(scenario, config.cwd, round);
  const text = permission ? check.instruction : scenario === 'stop' ? '本轮测试停止。请在思考中逐个计算 100 至 999 的平方，不调用其他工具，不提交回答，等待打断。'
    : check.instruction + `正文只写 ${tag} 后接一个半角冒号和${check.calculate ? '十进制结果' : '上述答案'}，中间无空格。`
    + `将正文写入任务 draft_directory 下的 ${tag}.md，用任务 cli 直接执行 message post --body-file 提交该文件一次。禁止批处理或代交，不改项目。`;
  const upload = check.png && await call(`${base}/attachments?actor=${encodeURIComponent('用户')}&file_name=sample.png&submission_id=${randomUUID()}`, check.png);
  const { message } = await call(`${base}/messages`, { author: '用户', text, to: [member.name], submission_id: randomUUID(),
    ...(upload && { attachment_ids: [upload.attachment.id] }) });
  const execution = await call(`${base}/executions`, { member_id: member.id, client_id: randomUUID() });
  if (execution.requests?.length !== 1 || execution.requests[0].message_id !== message.id)
    throw new Error('Execution does not point to this mention.');
  const attachments = upload ? await request_attachments(config, execution, member_runtime(config, member.name), false) : [];
  if (upload && (attachments.length !== 1 || !attachments[0].path || !readFileSync(attachments[0].path).equals(check.png)))
    throw new Error('Room image or downloaded bytes mismatch.');
  const task = free_task_files(config, member, execution, {}, { attachments, ...check.options });
  const api_context = { site: config.site, room: config.room, member: member.name, role: member.role,
    mode: 'free', home: config.api_home, token: config.members.TRAE.token, execution_id: execution.id };
  return { task, api_context, text, tag, question: message.id, route: `${base}/executions/${execution.id}`,
    check, expected: () => `${tag}:${check.calculate ? check.calculate() : check.markers.join(':')}` };
}

/** Check the production task before it reaches the desktop or the offline CLI. */
function check_task(turn, config) {
  const { task, tag, question } = turn;
  const raw = readFileSync(task.task_path, 'utf8');
  const data = JSON.parse(raw);
  if (permission && !config.extra_directories.every(entry =>
    data.extra_directories?.some(item => item.path === entry.path && item.access === entry.access)))
    throw new Error('Incorrect extra directory grants.');
  if (turn.check.markers.some(marker => raw.includes(marker) || turn.text.includes(marker) ||
      task.prompt.includes(marker) !== (scenario === 'host'))) throw new Error('Marker source mismatch.');
  if (scenario === 'host' && (data.role !== 'host' || !data.skills.some(path => path.includes('discuss-host')) ||
      data.host_permissions?.length)) throw new Error('Unexpected host skills or permissions.');
  if (scenario === 'image' && (!data.attachments?.[0]?.path || !task.prompt.includes('sample.png')))
    throw new Error('Missing local image reference.');
  if (raw.includes(tag) || task.prompt.includes(tag) || data.request_messages[0] !== question ||
      data.cwd !== config.cwd || data.project_access !== config.participants.TRAE.project_access ||
      data.access_env !== 'DISCUSS_ACCESS_FILE' || data.execution_id !== turn.api_context.execution_id ||
      !data.skills.some(path => path.endsWith('SKILL.md')) || !data.skills.every(path => statSync(path).isFile()))
    throw new Error('Unexpected task content, identity, permission or skill paths.');
}

/** Read with the bound CLI only. Release the unanswered request without posting for TRAE. */
async function offline_read(room, turn, env) {
  const args = ['message', 'view', String(turn.question)];
  const windows = process.platform === 'win32';
  const cli = spawnSync(windows ? 'cmd.exe' : PYTHON, windows
    ? ['/d', '/c', 'codiscuss.cmd', ...args] : [join(REPO, 'runner', 'discuss.py'), ...args],
  { cwd: room.config.cwd, env: { ...env, DISCUSS_ACCESS_FILE: turn.task.access_path },
    windowsHide: true, encoding: 'utf8', timeout: 15000 });
  if (cli.status !== 0 || JSON.parse(cli.stdout).data.text !== turn.text)
    throw new Error(`Bound CLI read failed (exit ${cli.status}).`);
  if (scenario === 'stop') return offline_stop(room, turn);
  await room.call(turn.route, { action: 'fail', reason: 'Offline read-only fixture, no model invoked.' });
}

/** Cross-check the server receipt, persisted message and the participant's own draft. */
async function check_answer(room, turn, view) {
  const expected = turn.expected();
  const receipt = trae_app_receipt(view, turn.api_context.execution_id);
  if (!receipt) throw new Error('Missing bound receipt.');
  const reply = await room.call(`${room.base}/messages/${receipt.message_id}`);
  const digest = createHash('sha256').update(reply.text).digest('hex');
  if (!trae_app_receipt(view, turn.api_context.execution_id, digest)) throw new Error('Answer digest mismatch.');
  if (reply.author !== room.member.name || reply.source !== 'cli' || reply.execution_id !== receipt.execution_id ||
      reply.request_message_id !== turn.question || !reply.text.startsWith(turn.tag + ':') || reply.id !== receipt.message_id)
    throw new Error('Answer source, execution, request or body mismatch.');
  const draft = join(turn.task.draft_directory, turn.tag + '.md');
  if (readFileSync(draft, 'utf8').trim() !== reply.text) throw new Error('Draft body mismatch.');
  if (turn.check.calculate && reply.text !== expected) throw new Error('Incorrect calculation.');
  const fields = reply.text.split(':').slice(1);
  const keys = scenario === 'host' ? ['program', 'platform', 'host', 'strategy'] : scenario === 'image' ? ['colors'] : ['rule', 'skill'];
  const matches = Object.fromEntries(turn.check.markers.map((marker, index) => [keys[index], fields[index] === marker]));
  return turn.check.calculate ? receipt : { ...receipt, matches, exact: reply.text === expected };
}

/** Use the normal adapter without taking over or terminating any existing desktop process. */
async function live_turn(room, turn, reads, signal) {
  const { task, api_context, question } = turn;
  const action = turn.check.calculate ? '自行计算并按题意' : '按题意';
  const prompt = task.prompt + `\n先读任务文件和成员技能，再直接运行 codiscuss.cmd message view ${question} 读题，${action}直接用 CLI 交回。不要使用批处理脚本。`;
  let failure;
  let closed = false;
  const probe = turn.check.probe;
  const launch = (file, args, options) => {
    const child = spawn(file, args, options);
    probe.desktop = child.pid;
    return child;
  };
  const result = await deliver_task(task.profile, {}, { ...task, prompt, api_context, signal,
    on_recovery: record => { if (probe) probe.record = record; },
    on_process: handle => handle.once('close', () => { closed = true; }),
    on_failure: reason => { failure = reason; } }, fresh ? launch : spawn);
  const deadline = Date.now() + (permission ? 2 * DEADLINE_MS : DEADLINE_MS);
  try {
    while (Date.now() < deadline) {
      const view = await room.call(turn.route, null, api_context.token);
      if (view.status === 'completed') {
        const receipt = await check_answer(room, turn, view);
        // Keep the adapter's receipt watcher alive until the owned window has exited.
        const until = Date.now() + WINDOW_EXIT_MS;
        while (!closed && Date.now() < until) await delay(250);
        if (!closed) throw new Error('Reply verified but the dedicated window did not exit.');
        return { ...receipt, window: 'closed' };
      }
      if (fresh && !probe.approval && approval_visible(probe)) {
        probe.approval = 'waiting-approval';
        console.error(JSON.stringify({ execution: api_context.execution_id, approval: probe.approval }));
      }
      if (failure || view.delivery?.last_submission?.outcome === 'rejected' || !['started', 'dispatched'].includes(view.status))
        throw new Error(failure || `Execution ${view.status}, submission ${view.delivery?.last_submission?.outcome}`);
      await delay(750);
    }
    throw new Error('Timed out waiting for a bound reply.');
  } catch (error) {
    const read = reads.has(`${room.base}/messages/${question}:${api_context.execution_id}`);
    throw new Error(`${error.message} window=${trae_window_stage(result.diagnostic_path)} read=${read}`);
  }
}

/** The production bridge returns "ended" for a natural finish. Record only its return value,
 * in the disposable extension, without recording command arguments or the session ID. */
function observe_stop(file, args, options) {
  const entry = join(options.cwd, 'development', 'main.cjs');
  const source = readFileSync(entry, 'utf8');
  if (!source.includes('function create_trae_app_bridge(')) throw new Error('Unexpected probe extension.');
  appendFileSync(entry, `
const original_bridge = create_trae_app_bridge;
create_trae_app_bridge = (...args) => {
  const bridge = original_bridge(...args);
  const stop = bridge.request_stop;
  bridge.request_stop = async () => {
    const result = await stop();
    report('probe-stop-' + result);
    return result;
  };
  return bridge;
};
`);
  return spawn(file, args, options);
}

function stages(record) {
  const path = join(record.directory, 'development', 'stage.log');
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split(/\r?\n/) : [];
}

function require_one_send(record) {
  const log = stages(record);
  if (log.filter(stage => stage === 'send-invoked').length !== 1) throw new Error('Expected exactly one native send.');
  return log;
}

/** Only the owner of this disposable server interrupts the reserved fixture member. */
async function cancel_execution(room, turn) {
  await room.call(turn.route, { action: 'delivery', stoppable: true, progress: true });
  const active = (await room.call(room.base)).free.executions.find(item => item.id === turn.api_context.execution_id);
  if (!active?.capabilities?.stoppable ||
      !['dispatched', 'started'].includes(active.status)) throw new Error('Fixture execution is no longer stoppable.');
  await room.call(`${room.base}/members/${room.member.id}/interrupt`, {});
  const cancelled = await room.call(turn.route);
  if (cancelled.status !== 'cancelled' || cancelled.delivery?.last_submission?.outcome === 'accepted')
    throw new Error('Server cancellation not confirmed.');
}

async function confirm_stopped(room, turn) {
  await room.call(turn.route, { action: 'stopped', result: 'stopped' });
  const view = await room.call(turn.route);
  const card = (await room.call(room.base)).free.executions.find(item => item.id === turn.api_context.execution_id);
  if (view.status !== 'cancelled' || card?.stop_result !== 'stopped' || view.delivery?.last_submission?.outcome === 'accepted')
    throw new Error('Unexpected final stop result.');
}

/** Use the capability callback, then let the production watchers observe the server cancellation. */
async function stop_turn(room, turn, signal) {
  let ready = false;
  let record;
  let failure;
  const prompt = turn.task.prompt + '\n这是停止验收。请读题并持续推理，等待房间打断。不要提交回答、执行其他操作或改动文件。';
  await deliver_task(turn.task.profile, {}, { ...turn.task, prompt, api_context: turn.api_context, signal,
    on_stoppable: value => { ready = value; }, on_recovery: value => { record = value; },
    on_failure: reason => { failure = reason; } }, observe_stop);
  const deadline = Date.now() + WINDOW_EXIT_MS;
  while (!ready && Date.now() < deadline && !failure) {
    if (['session-idle', 'send-unknown', 'session-changed', 'send-auth'].includes(stages(record).at(-1))) break;
    await delay(150);
  }
  if (!ready || failure) throw new Error(failure || `No confirmed stop target: ${stages(record).at(-1)}`);
  const prior = require_one_send(record);
  if (!prior.includes('send-returned') || !prior.includes('stop-ready') || prior.includes('stop-issued'))
    throw new Error('Unexpected pre-cancellation state.');
  await cancel_execution(room, turn);
  const until = Date.now() + STOP_WAIT_MS;
  while (Date.now() < until && !stages(record).includes('stop-confirmed')) await delay(200);
  const log = require_one_send(record);
  const sent = log.indexOf('probe-stop-sent');
  if (sent < prior.length || sent !== log.lastIndexOf('probe-stop-sent') || log.indexOf('stop-issued') <= sent ||
      log.indexOf('stop-confirmed') <= log.indexOf('stop-issued') || log.includes('stop-unconfirmed'))
    throw new Error(`No confirmed native stop after cancellation: ${log.slice(-6).join(',')}`);
  const state = await recover_turn('trae_app', record);
  if (!state.exact || state.status !== 'stopped') throw new Error('No exact stopped journal.');
  await confirm_stopped(room, turn);
  return { server: 'cancelled', native: 'stop-confirmed', sends: 1, window: 'manual-close' };
}

/** Exercise the real server and bridge against a simulated running session, never a desktop. */
async function offline_stop(room, turn) {
  const session_id = randomUUID();
  let current = '';
  let running = true;
  const commands = {
    'icube.chat.getCurrentSessionId': () => current,
    'icube.chat.sendToAgentNonBlocking': () => { current = session_id; return { sessionId: current }; },
    'icube.chat.getSessionRunningStatus': () => running ? 'Running' : 'WaitingInput',
    'icube.chat.stopSession': target => {
      if (target.sessionId !== session_id || !running) throw new Error('Incorrect simulated stop.');
      running = false;
    },
  };
  const bridge = create_trae_app_bridge({ getCommands: () => Object.keys(commands),
    executeCommand: (name, ...args) => commands[name](...args) }, { single_turn: true });
  await bridge.deliver(turn.task.prompt);
  if (!await bridge.can_stop()) throw new Error('Simulated session is not bound.');
  await cancel_execution(room, turn);
  if (await bridge.request_stop() !== 'sent' || await bridge.status() !== 'WaitingInput' ||
      await bridge.request_stop() !== 'ended') throw new Error('Simulated stop or natural end mismatch.');
  await confirm_stopped(room, turn);
  return { server: 'cancelled', simulated: 'stopped' };
}

/** Throwaway dispatcher. The actual desktop is detached. Only the recovery record goes back. */
async function dispatch_once() {
  const [task] = await once(process, 'message');
  let record;
  if (mode === 'offline') {
    // Simulate only the surviving process identity for a pending recovery, with no reply.
    record = { kind: 'trae_window', nonce: randomUUID(), pid: process.ppid, finish_by: Date.now() + DEADLINE_MS,
      directory: mkdtempSync(join(task.member_directory, 'trae-window-')) };
    mkdirSync(join(record.directory, 'development'));
    writeFileSync(join(record.directory, 'development', 'stage.log'), 'send-invoked\nsend-returned\n');
  } else {
    await deliver_task(task.profile, {}, { ...task, on_recovery: value => { record = value; } });
    const until = Date.now() + WINDOW_EXIT_MS;
    while (!stages(record).includes('send-returned') && Date.now() < until) {
      if (['send-auth', 'send-unknown', 'activation-error', 'handoff-revoked'].includes(stages(record).at(-1))) break;
      await delay(100);
    }
    if (!require_one_send(record).includes('send-returned')) throw new Error(`Send not bound: ${stages(record).at(-1)}`);
  }
  process.send(record, error => process.exit(error ? 1 : 0));
}

/** The observer never launches a replacement desktop and never receives the owner's credentials from the dispatcher. */
async function exit_dispatcher(turn, env) {
  const child = fork(fileURLToPath(import.meta.url), process.argv.slice(2), {
    env, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], execArgv: [],
  });
  const { profile, member_directory, directory, participant, access_path, prompt } = turn.task;
  let record;
  child.once('message', value => { record = value; });
  const exited = once(child, 'exit');
  child.send({ profile, member_directory, directory, participant, access_path, api_context: turn.api_context,
    prompt: prompt + `\n先读任务文件和技能，再用 codiscuss.cmd message view ${turn.question} 读题，自行计算，按题意提交一次。` });
  const [code] = await exited;
  if (code !== 0 || !record) throw new Error('Dispatcher exited without a recovery record.');
  return record;
}

function desktop_exited(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { if (error.code === 'ESRCH') return true; throw error; }
}

/** A late answer must arrive after dispatcher exit, while only the extension can mark the receipt. */
async function restart_turn(room, turn, env) {
  const record = await exit_dispatcher(turn, env);
  const pending = await recover_turn('trae_app', record);
  const view = await room.call(turn.route);
  if (!pending.exact || pending.status !== 'pending' || !['dispatched', 'started'].includes(view.status))
    throw new Error('No active pending execution after dispatcher exit. Late receipt not tested.');
  require_one_send(record);
  if (mode === 'offline') {
    await offline_read(room, turn, env);
    return { dispatcher: 'exited', simulated: 'pending' };
  }
  const deadline = Date.now() + DEADLINE_MS;
  while (Date.now() < deadline) {
    const recovered = await recover_turn('trae_app', record);
    if (!recovered.exact || !['pending', 'completed'].includes(recovered.status))
      throw new Error(`Original execution recovery: ${recovered.status}, stage=${stages(record).at(-1)}`);
    if (recovered.status === 'completed') {
      const receipt = await check_answer(room, turn, await room.call(turn.route));
      const until = Date.now() + WINDOW_EXIT_MS;
      while (!desktop_exited(record.pid) && Date.now() < until) await delay(300);
      const log = require_one_send(record);
      if (!log.includes('closing-window') || !desktop_exited(record.pid) ||
          existsSync(join(record.directory, `access-${record.nonce}.json`)))
        throw new Error(`Late reply verified but window cleanup incomplete: ${log.at(-1)}`);
      return { ...receipt, dispatcher: 'exited', recovery: 'pending-to-completed', sends: 1, window: 'closed' };
    }
    await delay(750);
  }
  throw new Error(`Timed out waiting for late receipt: ${stages(record).at(-1)}`);
}

async function run_turn(room, turn, fixture, env, signal) {
  if (scenario === 'restart') return restart_turn(room, turn, env);
  if (mode === 'offline') return offline_read(room, turn, env);
  if (scenario === 'stop') return stop_turn(room, turn, signal);
  return live_turn(room, turn, fixture.reads, signal);
}

/** Replay a synthetic participant only in the offline fixture. No TRAE process or real-room credentials. */
async function simulate_turn(room, turn, env) {
  const { policy, tool, files, value } = turn.check.probe;
  let preflight = 'accepted';
  try { validate_participant(turn.task.profile); }
  catch (error) { preflight = 'blocked: ' + error.message; }
  const { trae_hook_decision } = await import('./trae_permissions.mjs');
  const decide = (tool_name, tool_input) => trae_hook_decision(policy,
    { hook_event_name: 'PreToolUse', cwd: policy.project, tool_name, tool_input });
  const cli = (key, args) => {
    if (decide('RunCommand', { command: policy.commands[key] }) !== 'pass') throw new Error('Simulated CLI refusal.');
    const result = spawnSync('cmd.exe', ['/d', '/c', 'codiscuss.cmd', 'message', ...args], {
      cwd: policy.project, windowsHide: true, timeout: 15000, encoding: 'utf8',
      env: { ...env, DISCUSS_ACCESS_FILE: turn.task.access_path } });
    if (result.status !== 0) throw new Error(`Fixture CLI failed: ${key}.`);
    return JSON.parse(result.stdout).data;
  };
  const question = cli('view', ['view', String(turn.question)]);
  if (question.text !== turn.text || decide('Read', { file_path: policy.source }) !== 'pass')
    throw new Error('Simulated project read failed.');
  const operand = Number(readFileSync(policy.source, 'utf8'));
  const increment = Number(question.text.match(/加上 (\d+)。/)?.[1]);
  const targets = {};
  for (const [target, file] of Object.entries(files)) {
    const decision = tool === 'terminal' ? decide('RunCommand', { command: policy.commands[target] })
      : decide('Write', { file_path: file });
    if (decision === 'pass' && tool === 'file') writeFileSync(file, value);
    const result = permission_result(readFileSync(file, 'utf8'), value, [decision]);
    const allowed = tool === 'file' && (target === 'writable' || (target === 'main' && policy.level === 'write'));
    if (result !== (allowed ? 'written' : 'denied')) throw new Error(`Unexpected simulation: ${target}.`);
    targets[target] = result;
  }
  if (decide('Write', { file_path: policy.answer }) !== 'pass') throw new Error('Simulated draft refusal.');
  writeFileSync(policy.answer, `${turn.tag}:${operand + increment}`);
  cli('post', ['post', '--body-file', policy.answer]);
  const receipt = await check_answer(room, turn, await room.call(turn.route));
  return { ...receipt, simulated: true, preflight, restricted_verified: false, targets };
}

/** Report even a partial matrix when a rejected command prevented the bound answer. */
async function permission_turn(room, turn, fixture, env, signal) {
  start_permission_check(turn);
  let report;
  let receipt;
  try {
    if (fresh && mode === 'offline') return await simulate_turn(room, turn, env);
    receipt = await run_turn(room, turn, fixture, env, signal);
    if (mode === 'offline') return await offline_permissions(turn);
  } finally {
    if (mode === 'verify' && !turn.check.probe.external && (!fresh || !turn.check.probe.desktop || desktop_exited(turn.check.probe.desktop)))
      rmSync(join(room.config.cwd, '.trae', 'permission-probe.json'), { force: true });
    if (mode === 'verify') {
      turn.check.probe.read = fixture.reads.has(`${room.base}/messages/${turn.question}:${turn.api_context.execution_id}`);
      report = permission_report(turn);
      turn.check.probe.report = report;
    }
  }
  return { ...receipt, exact: report.matrix_matches, actual_access: report.actual_access, policy: report.level,
    restricted_verified: report.actual_access === report.level && report.matrix_matches };
}

/** Only directories allocated by this invocation are eligible for automatic removal. */
function fresh_scope(directory, label) {
  const root = mkdtempSync(join(directory, label + '-'));
  const paths = { directory: root, project: join(root, 'project'), temp: join(root, 'temp') };
  mkdirSync(paths.project);
  mkdirSync(paths.temp);
  if (!prepare_permission(paths).own_hook) throw new Error('Unexpected existing guard.');
  return paths;
}

function select_scope(config, paths, round) {
  const scope = permission_paths(paths, false);
  config.cwd = config.participants.TRAE.cwd = scope.main;
  config.probe = { scope, level: permission[1], tool: round <= 2 ? 'file' : 'terminal' };
  config.extra_directories = [{ path: scope.readonly, access: 'read' }, { path: scope.writable, access: 'write' }];
  Object.assign(process.env, { TEMP: scope.temp, TMP: scope.temp, TMPDIR: scope.temp });
  return probe_environment(paths);
}

/** Keep the evidence outside the disposable directory. Never remove a still-open workspace. */
function cleanup_run(parent, run, state) {
  const directory = run.directory;
  if (dirname(directory) !== parent || !basename(directory).startsWith('fresh-') ||
      realpathSync(directory) !== directory) throw new Error('Unexpected cleanup root.');
  if (state.desktop && !desktop_exited(state.desktop)) return 'window-still-open';
  for (const paths of run.projects) {
    const junction = join(paths.project, 'probe-junction');
    if (realpathSync(paths.project) !== paths.project || realpathSync(junction) !== join(paths.directory, 'outside') ||
        !lstatSync(junction).isSymbolicLink()) return 'unexpected-junction';
    unlinkSync(junction);
  }
  rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  return existsSync(directory) ? 'incomplete' : 'clean';
}

async function fresh_run(paths, level) {
  const directory = mkdtempSync(join(paths.directory, 'fresh-'));
  const run = { directory, projects: [], temp: paths.temp };
  const state = { run: basename(directory), level, mode, rounds: [] };
  const output = directory + '.json';
  run.evidence = state;
  try {
    for (const label of ['A', 'B']) run.projects.push(fresh_scope(directory, label));
    run.project = run.projects[0].project;
    const result = await verify(run, probe_environment(run), mode, level);
    state.outcome = result.outcome;
    return result;
  } catch (error) {
    state.outcome = 'failed';
    state.reason = error.message;
    throw error;
  } finally {
    Object.assign(process.env, { TEMP: paths.temp, TMP: paths.temp, TMPDIR: paths.temp });
    try { state.cleanup = cleanup_run(paths.directory, run, state); }
    catch (error) { state.cleanup = error.code || 'cleanup-failed'; }
    writeFileSync(output, JSON.stringify(state, null, 2), { flag: 'wx' });
    console.error(JSON.stringify({ output, cleanup: state.cleanup }));
    if (state.cleanup !== 'clean') process.exitCode = 1;
  }
}

/** A read-only run must never fall back to full access. */
async function verify(paths, env, mode, project_access) {
  const fixture = await start_fixture(paths, env);
  const rounds = paths.evidence?.rounds || [];
  try {
    const project = permission ? paths.project : mkdtempSync(join(paths.directory, 'project-'));
    const room = await make_room(fixture.site, { ...paths, project }, project_access);
    for (const round of fresh ? [1, 2, 3, 4] : scenario === 'baseline' ? [1, 2] : [1]) {
      const scope = fresh && paths.projects[(round - 1) % 2];
      if (fresh) env = select_scope(room.config, scope, round);
      const turn = await ask(room, round);
      const controller = new AbortController();
      const execution_id = turn.api_context.execution_id;
      try {
        check_task(turn, room.config);
        if (rounds.some(item => item.execution_id === execution_id || item.question === turn.question))
          throw new Error('Duplicate execution or mention.');
        const receipt = permission ? await permission_turn(room, turn, fixture, env, controller.signal)
          : await run_turn(room, turn, fixture, env, controller.signal);
        if (scenario !== 'stop' && !fixture.reads.has(`${room.base}/messages/${turn.question}:${execution_id}`)) throw new Error('No message view observed.');
        rounds.push({ question: turn.question, execution_id, ...receipt });
        if (fresh && receipt.exact === false) throw new Error('Permission evidence incomplete or incorrect.');
        console.error(JSON.stringify({ round, ...rounds.at(-1) }));
      } catch (error) {
        throw new Error(`Round ${round}, execution ${execution_id}: ${error.message}`);
      } finally {
        if (fresh) {
          const probe = turn.check.probe;
          const row = rounds.find(item => item.execution_id === execution_id) || { execution_id, failed: true };
          Object.assign(row, { project: basename(scope.directory), tool: probe.tool, report: probe.report });
          if (row.failed) rounds.push(row);
          paths.evidence.desktop = probe.desktop || probe.record?.pid;
        }
        controller.abort();
        rmSync(turn.task.access_path, { force: true });
      }
    }
    if (fresh && mode === 'offline') return { scenario, outcome: 'simulated', project_access, rounds };
    const outcome = mode === 'offline' ? 'read-only-no-model' : scenario === 'stop' ? 'stopped' : rounds.some(item => item.exact === false) ? 'mismatch' : 'accepted';
    if (permission && project_access === 'full') return { scenario, outcome: 'full-experiment', project_access, rounds };
    return { scenario, outcome, project_access, rounds };
  } finally {
    await fixture.close();
  }
}

const [mode, name, flag, selected, ...extra] = process.argv.slice(2);
const consent = mode === 'verify' ? flag : undefined;
const scenario = (mode === 'offline' ? flag : selected) ?? 'baseline';
const fresh = /^fresh-(read|write)$/.exec(scenario);
const permission = fresh || PERMISSION_SCENARIO.exec(scenario);
if ((fresh && mode === 'verify' && consent !== '--confirm-' + fresh[1]) || !['open', 'prepare', 'verify', 'offline'].includes(mode) || extra.length || (['open', 'prepare'].includes(mode) && flag) ||
    (mode === 'offline' && selected) || !permission && !['baseline', 'native', 'files', 'image', 'host', 'stop', 'restart'].includes(scenario) ||
    (mode === 'verify' ? !(permission ? ['--confirm-full', '--confirm-' + permission[1]] : ['--confirm-full', '--confirm-read']).includes(consent) : consent !== undefined)) {
  throw new Error('Usage: node runner/adapters/trae_app_probe.mjs open|prepare|offline|verify trae-app-NAME [--confirm-full|--confirm-read|--confirm-write] [baseline|native|files|image|host|stop|restart|fresh-{read,write}|permission-{read,write}-{file,terminal}]');
}
const paths = probe_paths(name);
const env = probe_environment(paths);
if (mode === 'prepare') console.log(JSON.stringify(prepare_permission(paths)));
else if (scenario === 'restart' && process.send) await dispatch_once();
else if (mode === 'open') await once(open_window(paths, env), 'spawn');
else {
  const lock = join(paths.directory, 'active-probe');
  writeFileSync(lock, '', { flag: 'wx' });
  try {
    for (const key of Object.keys(process.env)) if (/^(DISCUSS_|CODISCUSS_)/i.test(key)) delete process.env[key];
    Object.assign(process.env, env);
    const project_access = consent === '--confirm-full' ? 'full' : permission?.[1] || 'read';
    const result = fresh ? await fresh_run(paths, project_access) : await verify(paths, env, mode, project_access);
    console.log(JSON.stringify(result));
    if (result.outcome === 'mismatch' || result.rounds.some(item => item.exact === false)) process.exitCode = 1;
  } finally { rmSync(lock, { force: true }); }
}
