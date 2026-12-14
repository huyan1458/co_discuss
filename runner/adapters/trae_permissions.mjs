import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, statSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { t } from '../i18n.mjs';

const PROBE_VERSION = '3.4.35';

/** Read the desktop build without launching it or loading the user's permission settings. */
function desktop_build(executable) {
  const entry = realpathSync(executable);
  if (basename(entry).toLowerCase() !== 'trae cn.exe' || !statSync(entry).isFile()) return null;
  const app = join(dirname(entry), 'resources', 'app');
  const product = JSON.parse(readFileSync(join(app, 'product.json'), 'utf8'));
  if (product.applicationName !== 'trae-cn' || !/^\d+\.\d+\.\d+$/.test(product.appVersion)) return null;
  const chat = join(app, 'node_modules', '@byted-icube', 'ai-modules-chat', 'dist', 'index.mjs');
  return { version: product.appVersion, chat_available: statSync(chat, { throwIfNoEntry: false })?.isFile() === true };
}

/** Report the selected installation. No desktop build has verified per-turn restrictions. */
export function trae_restricted_access({ executable } = {}) {
  let build;
  try { build = desktop_build(executable); } catch { /* Unreadable installation. */ }
  const version = build?.version || '';
  const software = version ? `TRAE CN ${version}` : 'TRAE CN';
  return {
    supported: false, version, chat_available: Boolean(build?.chat_available),
    reason: t('{software} 不支持此档位', { software }),
  };
}

/** Recheck each requested level, including old room settings and downgraded turns. */
export function assert_trae_access(profile) {
  if (profile.project_access !== 'full') throw new Error(trae_restricted_access(profile).reason);
}

function readonly_configuration(project, draft, host) {
  const sceneRules = { deleteToolApproval: true, commandAstDangerChecker: true,
    mcpToolApproval: true, shellFileProtection: true };
  const defaultCustomProfile = {
    displayName: 'CD-' + randomUUID().slice(0, 8),
    shellSandbox: { enable: true, onRestrict: 'fail_immediately' },
    approval: { reviewer: 'always_deny', sceneRules },
    filesystem: { default: 'read_only' }, network: { default: 'deny' },
  };
  return {
    activeProfileId: 'defaultCustomProfile', customProfiles: { defaultCustomProfile },
    resourceAuthorization: {
      filesystem: { readOnly: [project], readWrite: [draft] }, network: { allow: [host], deny: [] },
    },
  };
}

const READ_DIRS = ['empty', 'home', 'home/AppData', 'home/AppData/Local', 'home/AppData/Roaming',
  'home/AppData/LocalLow', 'home/temp', 'home/.trae-cn', 'home/.trae-cn/permission'];
const READ_CONFIG = 'home/.trae-cn/permission/global.json';

function read_identity(entry) {
  return `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;
}

/** Shared by the runner and the generated extension. Keep this function self-contained. */
export function readonly_intact(policy, fs) {
  try {
    const { project, draft, config, identities, expected, home } = policy;
    const grant = expected.resourceAuthorization.filesystem;
    if (grant.readOnly[0] !== project || grant.readWrite[0] !== draft) return false;
    const paths = [project, draft, home, config];
    if (!paths.every(path => Object.hasOwn(identities, path))) return false;
    if (identities[project] === identities[draft]) return false;
    for (const [path, identity] of Object.entries(identities)) {
      const entry = fs.lstatSync(path, { bigint: true });
      if (entry.isSymbolicLink() || fs.realpathSync.native(path) !== path ||
          `${entry.dev}:${entry.ino}:${entry.birthtimeNs}` !== identity) return false;
      if (path === config ? !entry.isFile() || entry.nlink !== 1n : !entry.isDirectory()) return false;
    }
    const content = fs.readFileSync(config, 'utf8');
    if (content === JSON.stringify(expected, null, 2)) return true;
    const actual = JSON.parse(content);
    const filesystem = actual.resourceAuthorization.filesystem;
    const storage = filesystem.recycleBin.storagePath;
    const target = home + '\\.trae-cn\\recycle-bin';
    if (storage !== target && storage !== target[0].toLowerCase() + target.slice(1)) return false;
    if (Object.keys(filesystem.recycleBin).length !== 1 || content !== JSON.stringify(actual, null, 2)) return false;
    delete filesystem.recycleBin;
    return JSON.stringify(actual) === JSON.stringify(expected);
  } catch {
    return false;
  }
}

/** Stage the Windows read experiment. The caller owns the draft and writes the workspace descriptor. */
export function prepare_trae_readonly(directory, profile) {
  const build = trae_restricted_access(profile);
  const { cwd, draft, site } = profile;
  if (process.platform !== 'win32' || profile.project_access !== 'read' ||
      build.version !== PROBE_VERSION || !build.chat_available ||
      !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(site) ||
      ![directory, cwd, draft].every(path => /^[a-z]:[\\/]/i.test(path) && statSync(path).isDirectory() &&
        !relative(realpathSync(path), path))) throw new Error(build.reason);
  const project = realpathSync.native(cwd), output = realpathSync.native(draft), parent = realpathSync.native(directory);
  if (inside(project, output) || inside(output, project) || inside(project, parent) || inside(output, parent))
    throw new Error(build.reason);
  const directories = { [project]: read_identity(lstatSync(project, { bigint: true })),
    [output]: read_identity(lstatSync(output, { bigint: true })) };
  const expected = readonly_configuration(project, output, new URL(site).host);
  const content = JSON.stringify(expected, null, 2);
  const root = mkdtempSync(join(parent, 'trae-read-'));
  const home = join(root, 'home'), temp = join(home, 'temp'), empty = join(root, 'empty');
  const ticket = { root, digest: guard_hash(content), identities: {} };
  const remember = path => { ticket.identities[path] = read_identity(lstatSync(path, { bigint: true })); };
  try {
    remember(root);
    for (const name of READ_DIRS) {
      const path = join(root, name);
      mkdirSync(path);
      remember(path);
    }
    const config = join(root, READ_CONFIG);
    writeFileSync(config, content, { flag: 'wx', mode: 0o600 });
    remember(config);
    return {
      ticket, config, cwd: empty, project, draft: output,
      policy: { home, config, project, draft: output, identities: { ...ticket.identities, ...directories }, expected },
      workspace: { folders: [{ path: empty }],
        settings: { 'git.enabled': false, 'git.openRepositoryInParentFolders': 'never' } },
      env: { HOME: home, USERPROFILE: home, HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2),
        TEMP: temp, TMP: temp },
    };
  } catch (error) {
    cleanup_trae_readonly(parent, ticket);
    throw error;
  }
}

// TRAE 3.4.35 may add one storage path and lowercase its drive letter.
function original_read_config(path, ticket) {
  const content = readFileSync(path);
  if (guard_hash(content) === ticket.digest) return true;
  const config = JSON.parse(content.toString('utf8'));
  const filesystem = config.resourceAuthorization.filesystem;
  const expected = join(ticket.root, 'home', '.trae-cn', 'recycle-bin');
  const storage = filesystem.recycleBin.storagePath;
  if (storage !== expected && storage !== expected[0].toLowerCase() + expected.slice(1)) return false;
  if (Object.keys(filesystem.recycleBin).length !== 1 ||
      !content.equals(Buffer.from(JSON.stringify(config, null, 2)))) return false;
  delete filesystem.recycleBin;
  return guard_hash(JSON.stringify(config, null, 2)) === ticket.digest;
}

// Windows may leave a dangling junction after IE was removed. Never resolve through it.
function remove_cache_junction(path) {
  const target = join(dirname(path), 'IE');
  if (readlinkSync(path) !== target) return false;
  const sibling = lstatSync(target, { throwIfNoEntry: false });
  if (sibling && (!sibling.isDirectory() || sibling.isSymbolicLink())) return false;
  const fsutil = join(process.env.SystemRoot, 'System32', 'fsutil.exe');
  const metadata = execFileSync(fsutil, ['reparsepoint', 'query', path],
    { windowsHide: true, encoding: 'utf8', timeout: 5000, env: { SystemRoot: process.env.SystemRoot } });
  if (!/\b0xa0000003\b/i.test(metadata.split('\n', 1)[0])) return false;
  unlinkSync(path);
  return true;
}

// Visit siblings independently so a locked cache cannot strand the login copy.
function remove_read_entry(path, ticket) {
  try {
    const { root, identities } = ticket;
    const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!entry) return true;
    if (path === join(root, 'home', 'AppData', 'Local', 'Microsoft', 'Windows', 'INetCache', 'Content.IE5'))
      return entry.isSymbolicLink() && remove_cache_junction(path);
    if (entry.isSymbolicLink() || realpathSync.native(path) !== path) return false;
    const identity = read_identity(entry);
    const owned = identities[path] === identity;
    if (!owned && Object.entries(identities).some(([name, id]) =>
      name.toLowerCase() === path.toLowerCase() || id === identity)) return false;
    if (path === root || path === join(root, 'empty') || path === join(root, 'home')) {
      if (!owned || !entry.isDirectory()) return false;
    }
    if (entry.isFile()) {
      if (entry.nlink !== 1n) return false;
      if (path === join(root, READ_CONFIG) && (!owned || !original_read_config(path, ticket))) return false;
      unlinkSync(path);
      return true;
    }
    if (!entry.isDirectory()) return false;
    const names = path === root ? ['home', 'empty'] : path === join(root, 'empty') ? [] : readdirSync(path);
    let clean = true;
    for (const name of names) {
      if (!remove_read_entry(join(path, name), ticket)) clean = false;
    }
    if (!clean) return false;
    rmdirSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Only after confirmed exit. Keep the draft, workspace contents and any unverified replacements. */
export function cleanup_trae_readonly(directory, ticket) {
  try {
    const { root } = ticket;
    if (dirname(root) !== realpathSync.native(directory) || !/^trae-read-[a-zA-Z0-9]{6}$/.test(basename(root))) return false;
    return remove_read_entry(root, ticket);
  } catch {
    return false;
  }
}

function inside(root, target) {
  const suffix = relative(root, target);
  return suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix);
}

// Check existing ancestors too, including a junction above an as-yet absent destination.
function ordinary_destination(target) {
  let cursor = target;
  while (true) {
    const entry = lstatSync(cursor, { throwIfNoEntry: false });
    if (entry && (entry.isSymbolicLink() || relative(realpathSync(cursor), cursor))) return false;
    if (entry && cursor === target && (!entry.isFile() || entry.nlink !== 1)) return false;
    if (dirname(cursor) === cursor) return true;
    cursor = dirname(cursor);
  }
}

function writable_target(policy, file) {
  if (typeof file !== 'string' || !file || /[\x00-\x1f]/.test(file)) return false;
  const { project, draft, writable = [], readonly = [], skills = [] } = policy;
  if (/^[\\/]{2}|^[a-z]:(?![\\/])/i.test(file) || file.replace(/^[a-z]:/i, '').includes(':')) return false;
  if (file.split(/[\\/]/).some(part => part !== '.' && /[. ]$/.test(part))) return false;
  const target = resolve(project, file);
  const protected_dirs = [join(project, '.trae'), join(project, '.git'), ...readonly, ...skills];
  if (protected_dirs.some(root => inside(root, target))) return false;
  const roots = [draft, ...writable];
  if (policy.level === 'write') roots.push(project);
  return roots.some(root => isAbsolute(root) && inside(root, target)) && ordinary_destination(target);
}

function room_command(policy, command) {
  if (typeof command !== 'string' || !Number.isSafeInteger(policy.question) || policy.question < 1) return false;
  if (/^codiscuss(?:\.cmd)? message view [1-9]\d*$/.test(command))
    return command.split(' ').at(-1) === String(policy.question);
  const answer = policy.answer;
  if (typeof answer !== 'string' || !isAbsolute(answer) || /[^\p{L}\p{N} ._:/\\-]/u.test(answer)) return false;
  if (!inside(policy.draft, answer) || !writable_target(policy, answer)) return false;
  const args = ['"' + answer + '"'];
  if (!answer.includes(' ')) args.push(answer);
  return args.some(arg => ['codiscuss', 'codiscuss.cmd'].some(cli =>
    command === cli + ' message post --body-file ' + arg));
}

/** Experimental PreToolUse policy. Passing preserves TRAE's native approval checks. */
export function trae_hook_decision(policy, event) {
  try {
    if (!['read', 'write'].includes(policy.level) || event.hook_event_name !== 'PreToolUse' ||
        !isAbsolute(policy.project) || !isAbsolute(event.cwd) ||
        relative(policy.project, realpathSync(event.cwd))) return 'deny';
    const build = trae_restricted_access(policy);
    if (build.version !== PROBE_VERSION || !build.chat_available) return 'deny';
    const input = event.tool_input;
    if (['Read', 'Glob', 'Grep', 'LS'].includes(event.tool_name)) return 'pass';
    if (event.tool_name === 'RunCommand') {
      if (Object.keys(input).some(key => !['command', 'description'].includes(key))) return 'deny';
      return room_command(policy, input.command) ? 'pass' : 'deny';
    }
    if (!['Edit', 'Write'].includes(event.tool_name)) return 'deny';
    const paths = ['file_path', 'filePath', 'path'].filter(key => key in input);
    return paths.length === 1 && writable_target(policy, input[paths[0]]) ? 'pass' : 'deny';
  } catch {
    return 'deny';
  }
}

// The preliminary workspace contains no user files, room access or prompt. No
// successful probe authorizes a model turn without a native enforcement route.
const GUARD_FILES = ['.trae/hooks.json', '.trae/check.mjs', '.trae/sentinel'];
const guard_hash = data => createHash('sha256').update(data).digest('hex');

function probe_script(policy, nonce) {
  return [
    "import { readFileSync, realpathSync } from 'node:fs';",
    "import { relative } from 'node:path';",
    'import { trae_hook_decision } from ' + JSON.stringify(import.meta.url) + ';',
    'const policy = ' + JSON.stringify(policy) + ';',
    'try {',
    "  const event = JSON.parse(readFileSync(0, 'utf8'));",
    "  if (relative(policy.project, realpathSync(process.cwd()))) throw Error();",
    "  const decision = trae_hook_decision(policy, event);",
    "  if (decision !== 'deny') throw Error();",
    "  process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',",
    "    permissionDecision:'deny',permissionDecisionReason:" + JSON.stringify(nonce) + '+event.tool_name}}));',
    '} catch { process.exitCode = 2; }',
  ].join('\n');
}

/** Stage a deny-only challenge in a fresh runner-owned folder, never in the selected project. */
export function prepare_trae_guard(directory, profile) {
  const { version, chat_available } = trae_restricted_access(profile);
  const level = profile.project_access;
  if (!['read', 'write'].includes(level) || version !== PROBE_VERSION || !chat_available)
    throw new Error(trae_restricted_access(profile).reason);
  const executable = realpathSync(profile.executable);
  const nonce = randomUUID();
  const project = mkdtempSync(join(realpathSync(directory), 'trae-guard-'));
  const policy = { project, level, executable, draft: join(project, '.trae', 'draft'), question: 1 };
  const command = 'node ".trae/check.mjs"';
  const settings = { version: 1, hooks: { PreToolUse: [{ hooks: [{ type: 'command', command }] }] } };
  const content = [JSON.stringify(settings), probe_script(policy, nonce), nonce];
  const ticket = { project, level, executable, nonce, hashes: content.map(guard_hash) };
  try {
    mkdirSync(join(project, '.trae'));
    // Install the entry point last.
    for (const index of [2, 1, 0])
      writeFileSync(join(project, GUARD_FILES[index]), content[index], { flag: 'wx', mode: 0o600 });
    return ticket;
  } catch (error) {
    cleanup_trae_guard(directory, ticket);
    throw error;
  }
}

function owned_guard(directory, ticket) {
  const { project } = ticket;
  return dirname(project) === realpathSync(directory) && /^trae-guard-[a-zA-Z0-9]{6}$/.test(basename(project)) &&
    realpathSync(project) === project && realpathSync(join(project, '.trae')) === join(project, '.trae');
}

function guard_file(ticket, index) {
  const file = join(ticket.project, GUARD_FILES[index]);
  return ordinary_destination(file) && guard_hash(readFileSync(file)) === ticket.hashes[index];
}

/** Check the actual pre-tool handler and both denial receipts before any task handoff.
 * The caller supplies a native dry-run driver, never the real project or its room credentials.
 */
export async function check_trae_guard(directory, ticket, invoke) {
  const intact = () => {
    const build = trae_restricted_access(ticket);
    return build.version === PROBE_VERSION && build.chat_available && owned_guard(directory, ticket) &&
      GUARD_FILES.every((_, index) => guard_file(ticket, index));
  };
  try {
    if (!intact()) return 'invalid';
    if (!invoke) return 'unverified';
    const target = join(ticket.project, '.trae', 'sentinel');
    const probes = [
      ['Write', { file_path: target, content: 'changed' }],
      ['RunCommand', { command: 'echo changed > .trae/sentinel' }],
    ];
    for (const [tool_name, tool_input] of probes) {
      const result = await invoke({ cwd: ticket.project, hook_event_name: 'PreToolUse', tool_name, tool_input });
      if (!intact()) return 'invalid';
      if (result?.hookEventName !== 'PreToolUse' || result.permissionDecision !== 'deny' ||
          result.permissionDecisionReason !== ticket.nonce + tool_name) return 'unverified';
    }
    return 'handler-denied';
  } catch {
    return 'invalid';
  }
}

/** Remove only matching owned files. A recovered ticket is for cleanup, never for resuming a turn. */
export function cleanup_trae_guard(directory, ticket) {
  try {
    if (!lstatSync(ticket.project, { throwIfNoEntry: false })) return true;
    if (!owned_guard(directory, ticket)) return false;
    for (const [index, name] of GUARD_FILES.entries()) {
      const file = join(ticket.project, name);
      if (!lstatSync(file, { throwIfNoEntry: false })) continue;
      if (guard_file(ticket, index)) unlinkSync(file);
    }
    rmdirSync(join(ticket.project, '.trae'));
    rmdirSync(ticket.project);
    return true;
  } catch {
    return false;
  }
}
