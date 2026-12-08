/** DSH 0.2.2-rc.3 headless plugin for the room's restricted tool set. */
import { execFile } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { t } from '../i18n.mjs';
import { allowed_command, literal_words } from './claude_lockdown_hook.mjs';
import { tree_killable } from './common.mjs';

export const name = 'codiscuss-lockdown';
export const inject = ['fs', 'shell', 'tools'];
const SUPPORTED_VERSION = '0.2.2-rc.3';
const ROOM_CLI = fileURLToPath(new URL('../codiscuss.mjs', import.meta.url));
const CORE_TOOLS = ['pwsh', 'read', 'write', 'edit'];
const OPTIONAL_TOOLS = ['apply_patch', 'grep', 'glob', 'skill', 'todo_write'];
const COMMAND_TIMEOUT_MS = 20_000;
const COMMAND_OUTPUT_LIMIT = 1024 * 1024;
const ROOM_CALL = Symbol('codiscuss room command');

/** Read the version from the same package entry that starts the guard. */
export function dsh_restricted_access(entry) {
  let version = '';
  try {
    const manifest = join(dirname(realpathSync(entry)), '..', 'package.json');
    const info = JSON.parse(readFileSync(manifest, 'utf8'));
    if (info.name === '@deepseek-ai/dsh' && /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(info.version)) version = info.version;
  } catch { /* A missing or unreadable package cannot be verified. */ }
  if (version === SUPPORTED_VERSION) return { supported: true, version, verified_version: SUPPORTED_VERSION };
  const template = version
    ? '本机 DeepSeek Harness 为 {version}，共议已验证 {verified} 的只读和可写档。请手动切到全放开档或更新共议。'
    : '无法识别本机 DeepSeek Harness 版本，共议已验证 {verified} 的只读和可写档。请手动切到全放开档或更新共议。';
  const params = { version, verified: SUPPORTED_VERSION };
  return { supported: false, version, verified_version: SUPPORTED_VERSION, reason: t(template, params),
    reason_text: { template, params } };
}

function contains(root, path) {
  const rest = relative(root, path);
  return !isAbsolute(rest) && rest !== '..' && !rest.startsWith('..' + sep);
}

/** Resolve through DSH twice so each mutation uses the same canonical target that passed the policy. */
export async function install_file_policy(fs, config) {
  const resolve_roots = roots => Promise.all(roots.map(path => fs.resolve(path)));
  const [writable, protected_dirs, skill_dirs, [knowledge]] = await Promise.all([
    resolve_roots(config.writable), resolve_roots(config.protected_dirs), resolve_roots(config.skill_dirs),
    resolve_roots(config.knowledge ? [config.knowledge] : []),
  ]);
  fs.checkedTarget = async target => {
    const fresh = await fs.resolve(target.displayPath);
    const denied = root => contains(root.displayPath, fresh.displayPath) || contains(root.targetKey, fresh.targetKey);
    const in_knowledge = knowledge && contains(knowledge.displayPath, fresh.displayPath) && contains(knowledge.targetKey, fresh.targetKey);
    const protected_skill = skill_dirs.some(root => denied(root) && !(in_knowledge && root.targetKey !== knowledge.targetKey
      && contains(root.displayPath, knowledge.displayPath) && contains(root.targetKey, knowledge.targetKey)));
    if (protected_dirs.some(denied) || protected_skill || !writable.some(root => contains(root.targetKey, fresh.targetKey))) {
      throw new Error(t('DeepSeek Harness 文件写入超出本次授予的目录'));
    }
    return fresh;
  };
}

/** Apply the same file policy to local outputs explicitly selected in room commands. */
async function check_cli_outputs(fs, args, cwd) {
  const spec = args[0] === 'attachment' ? { dest: { type: 'string', multiple: true } }
    : args[0] === 'share-card' ? { out: { type: 'string', short: 'o', multiple: true } } : null;
  if (!spec) return;
  const { values } = parseArgs({ args: args.slice(1), options: spec, strict: false, allowPositionals: true });
  for (const path of values.dest || values.out || []) {
    await fs.checkedTarget(await fs.resolve(path, { cwd }));
  }
}

/** The model provides only a room command. Spawn the shipped CLI as argv in the fixed workspace. */
async function room_command(command, signal, config, fs) {
  if (typeof command !== 'string' || !allowed_command(command, config.extra_commands))
    throw new Error(t('DeepSeek Harness 只允许执行单条共议房间命令'));
  const args = literal_words(command).slice(1);
  await check_cli_outputs(fs, args, config.cwd);
  return new Promise((resolve, reject) => {
    tree_killable(execFile(process.execPath, [ROOM_CLI, ...args], {
      cwd: config.cwd, signal, windowsHide: true, timeout: COMMAND_TIMEOUT_MS, maxBuffer: COMMAND_OUTPUT_LIMIT,
    }, (error, stdout, stderr) => {
      if (error && !Number.isInteger(error.code)) reject(error);
      else resolve({ text: stdout + stderr, exit_code: error?.code ?? 0 });
    }));
  });
}

function register_room_tool(ctx, config) {
  // Cut off the native executor, including requests from other shell consumers.
  ctx.shell.execute = spec => room_command(spec?.[ROOM_CALL], spec?.signal, config, ctx.fs);
  ctx.tools.register({
    name: 'pwsh',
    description: 'Run one allowed codiscuss room command as literal arguments.',
    parameters: { type: 'object', additionalProperties: false, required: ['command'],
      properties: { command: { type: 'string' } } },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' }, exit_code: { type: 'number' } }, required: ['text', 'exit_code'] },
      render: (_args, value) => [{ type: 'text', text: value.text + '\nExit code: ' + value.exit_code }],
    },
    execute(args, exec) {
      const command = Object.keys(args || {}).length === 1 ? args.command : undefined;
      return ctx.shell.execute({ [ROOM_CALL]: command, signal: exec.signal });
    },
  });
}

/** Publish readiness only after the file guard, replacement tool and tool restriction are installed. */
export async function apply(ctx, config) {
  const access = dsh_restricted_access(process.argv[1]);
  if (!access.supported) throw new Error(access.reason);
  if (typeof ctx.fs.checkedTarget !== 'function' || typeof ctx.shell.execute !== 'function') {
    throw new Error(t('DeepSeek Harness 的受限档需要已验证的 {version} 版文件工具', { version: SUPPORTED_VERSION }));
  }
  await install_file_policy(ctx.fs, config);
  register_room_tool(ctx, config);
  ctx.on('agent/created', ({ agent }) => {
    const optional = OPTIONAL_TOOLS.filter(tool => ctx.tools.get(tool));
    agent.ctx.tools.restrict({ allow: [...CORE_TOOLS, ...optional] });
  });
  ctx.provide('codiscussLockdown', true);
}
