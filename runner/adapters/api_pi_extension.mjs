/**
 * Pi extension loaded into the `pi --mode rpc` process of one model API execution (api_pi.mjs starts it). It registers
 * the member's provider and web tools. Pi's own read, bash, edit and write tools are checked against the access tier.
 *
 * Input: `CODISCUSS_PI_CONTEXT` names the execution's private context file; `CODISCUSS_PI_KEY` holds the API key, which
 * the model never sees. Fatal tool errors go to the runner in the tool result's `details.codiscuss`.
 */
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
// Pi's extension loader binds static SDK imports to its own bundled modules.
import { getBuiltinModel } from '@earendil-works/pi-ai/providers/all';
import { execute_tool, extension_context, participant_tools } from './api.mjs';
import { APPROVAL_PREFIX, PI_PROVIDER, PI_TEXT_PROVIDER, pi_provider } from './api_pi.mjs';
import { takes_images } from './profiles.mjs';
import { web_tools } from './api_web.mjs';
import { allowed_command } from './claude_lockdown_hook.mjs';

const NEVER = new AbortController().signal;

// Pi's own tool path rules (dist/utils/paths.js normalizePath, as its tools call it): unicode spaces, a leading @,
// Git Bash drive paths (/c/…, /mnt/c/…, /cygdrive/c/…), ~ for the home folder and file:// URLs.
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * The absolute path a Pi tool would open for the path the model gave, as Pi's tools compute it, with links and
 * junctions followed so a folder linked from inside the project cannot reach outside it. For a path not there yet,
 * its nearest existing parent is followed.
 */
export function pi_tool_path(given, cwd = process.cwd(), platform = process.platform, home = homedir()) {
  let path = String(given ?? '').replace(UNICODE_SPACES, ' ');
  if (path.startsWith('@')) path = path.slice(1);
  if (platform === 'win32' && path.startsWith('/') && !path.startsWith('//') && !path.includes('\\')) {
    const drive = path.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
    if (drive) path = `${drive[1].toUpperCase()}:\\${(drive[2] || '').replaceAll('/', '\\')}`;
  }
  if (path === '~') path = home;
  else if (path.startsWith('~/') || (platform === 'win32' && path.startsWith('~\\'))) path = join(home, path.slice(2));
  if (/^file:\/\//.test(path)) path = fileURLToPath(path);
  return real(isAbsolute(path) ? resolve(path) : resolve(cwd, path));
}

/** A path with its links followed, through its nearest existing parent when it does not exist yet. */
function real(path) {
  try { return realpathSync.native(path); }
  catch (error) {
    if (error.code !== 'ENOENT' || lstatSync(path, { throwIfNoEntry: false })) throw error;
  }
  const parent = dirname(path);
  return parent === path ? path : join(real(parent), basename(path));
}

/** Whether a real path is inside one of the protected or authorized roots. */
function inside(target, folders) {
  return folders.some(folder => {
    const rest = relative(real(resolve(folder)), target);
    return rest !== '..' && !rest.startsWith('..' + sep) && !isAbsolute(rest);
  });
}

const READ_TOOLS = new Set(['read', 'grep', 'find', 'ls']);
const WRITE_TOOLS = new Set(['write', 'edit']);
const APPROVAL_DIALOG_TIMEOUT_MS = 125_000;

/** Check the real path and hand Pi that same absolute path. */
function confined_file(confine, input, writing, cwd) {
  const field = Object.hasOwn(input, 'path') ? 'path' : Object.hasOwn(input, 'file_path') ? 'file_path' : '';
  try {
    const target = pi_tool_path(field ? input[field] : '.', cwd);
    if (target !== target.replace(UNICODE_SPACES, ' ')) return { reason: '无法安全解析文件路径 / Cannot safely resolve the file path', askable: false };
    const in_service = inside(target, [confine.service]);
    if (writing) {
      // A workflow skill tree may contain this member's explicitly writable knowledge directory.
      const protected_skill = inside(target, confine.task_skills) && !inside(target, confine.knowledge);
      if (protected_skill || inside(target, confine.denied) || (in_service && !inside(target, confine.owned))) {
        return { reason: '该路径属于只读或服务受保护目录，禁止编辑 / Cannot edit a read-only or protected service path', askable: false };
      }
      if (!confine.full && !inside(target, confine.writable)) {
        if (confine.read_only_project && inside(target, [confine.read_only_project])) {
          return { reason: '项目文件只读或路径未授予写权限 / Path is not writable at this access level', askable: false };
        }
        if (field) input[field] = target;
        return { reason: '项目文件只读或路径未授予写权限 / Path is not writable at this access level', askable: true };
      }
    } else if (basename(target).toLowerCase().endsWith('.access.json') || inside(target, confine.private_files)
      || (in_service && !inside(target, confine.service_readable))) {
      return { reason: '当前权限档只能读取授权路径和本成员的非凭据运行文件 / Read access is limited to authorized paths', askable: false };
    } else if (!inside(target, confine.readable)) {
      if (field) input[field] = target;
      return { reason: '当前权限档只能读取授权路径和本成员的非凭据运行文件 / Read access is limited to authorized paths', askable: true };
    }
    if (field) input[field] = target;
  } catch {
    return { reason: '无法安全解析文件路径 / Cannot safely resolve the file path', askable: false };
  }
}

/** Return a refusal for a native Pi tool call that exceeds the member's access tier. */
export function confined_call(confine, event, cwd = process.cwd()) {
  const input = event.input || {};
  const writing = WRITE_TOOLS.has(event.toolName);
  if (writing || (!confine.full && READ_TOOLS.has(event.toolName))) {
    const verdict = confined_file(confine, input, writing, cwd);
    return verdict ? { block: true, askable: verdict.askable, reason: verdict.reason } : undefined;
  }
  if (confine.full) return undefined;
  if (['bash', 'powershell'].includes(event.toolName)) {
    return allowed_command(input.command, confine.extra_commands || []) ? undefined
      : { block: true, askable: true, reason: '命令只能是单条 codiscuss 任务子命令，参数必须是字面值。正文含特殊符号时请通过 --body-file 提交 / Only one codiscuss task command with literal arguments is allowed. Use --body-file for text with special characters' };
  }
  return confine.tools.includes(event.toolName) ? undefined
    : { block: true, askable: false, reason: '当前权限档不允许使用此工具 / This tool is not allowed at the current access level' };
}

/** Ask the runner over Pi's extension UI channel when an askable tool call exceeds the tier. */
async function check_confined_call(confine, event, ctx) {
  const verdict = confined_call(confine, event, ctx?.cwd);
  if (!verdict) return undefined;
  if (!confine.ask || !verdict.askable || typeof ctx?.ui?.select !== 'function') {
    return { block: true, reason: verdict.reason };
  }
  const title = `${APPROVAL_PREFIX}${JSON.stringify({ tool: event.toolName, input: event.input || {} })}`;
  const decision = await ctx.ui.select(title, ['allow', 'deny', 'expired'], { timeout: APPROVAL_DIALOG_TIMEOUT_MS });
  if (decision === 'allow') return undefined;
  if (decision === 'too_long') {
    return { block: true, reason: '命令过长，请缩短命令或改用脚本文件后重试。 / Command too long. Shorten it or use a script file, then try again.' };
  }
  if (decision === 'deny') return { block: true, reason: '房主拒绝 / The session owner declined.' };
  return { block: true, reason: '审批超时 / Approval timed out.' };
}

/** The model-facing text of one tool result: file tools return text, the rest JSON. */
function result_text(result) {
  return typeof result === 'string' ? result : JSON.stringify(result);
}

export default function codiscuss_room(pi) {
  const setup = JSON.parse(readFileSync(process.env.CODISCUSS_PI_CONTEXT, 'utf8'));
  const key = process.env.CODISCUSS_PI_KEY || '';
  // Pi's shell commands inherit this process's environment: the key leaves it once read, and the provider holds it.
  delete process.env.CODISCUSS_PI_KEY;
  const redact = text => (key ? String(text).replaceAll(key, '[已隐藏]') : String(text));
  const context = extension_context(setup, key);
  const { profile, base_url } = setup;
  const builtin_model = profile.api_protocol === 'anthropic'
    ? getBuiltinModel('anthropic', profile.model) : undefined;
  pi.registerProvider(PI_PROVIDER, pi_provider(profile, base_url, key, builtin_model));
  // Switched to when the provider refuses images (api_pi.mjs `pi_delivery`).
  if (takes_images(profile)) pi.registerProvider(PI_TEXT_PROVIDER, pi_provider({ ...profile, image_input: 'text' }, base_url, key, builtin_model));
  // After that switch, attachments read on demand no longer come with their images.
  pi.on('model_select', event => { context.image_input = Boolean(event.model?.input?.includes('image')); });
  const definitions = setup.external_access ? participant_tools(context) : [
    ...web_tools(context), ...participant_tools(context).filter(tool => tool.name === 'read_proposal'),
  ];
  if (setup.external_access) {
    const allowed = definitions.map(item => item.name);
    pi.on('session_start', () => pi.setActiveTools(allowed));
    pi.on('tool_call', event => allowed.includes(event.toolName) ? undefined :
      { block: true, reason: '外部成员不能使用此工具 / Tool is not available for an external member' });
  } else if (setup.confine) {
    const confine = { ...setup.confine, extra_commands: setup.extra_commands || [], tools: definitions.map(item => item.name) };
    pi.on('tool_call', (event, ctx) => check_confined_call(confine, event, ctx));
  }
  for (const definition of definitions) {
    pi.registerTool({
      name: definition.name, label: definition.name, description: definition.description,
      promptSnippet: `${definition.name}: ${definition.description}`, parameters: definition.parameters,
      // Room writes and file edits keep the order the model gave them, as the in-runner loop ran them.
      executionMode: 'sequential',
      async execute(_id, params, signal, _on_update, ctx) {
        const edits = [];
        const call_context = { ...context, signal: signal || NEVER, on_edits: paths => edits.push(...paths) };
        try {
          const outcome = await execute_tool(call_context, { name: definition.name, arguments: params }, definitions);
          const terminal = Boolean(outcome.terminal);
          // An image read on demand goes with the result, through the same image input as the task's images.
          return { content: [{ type: 'text', text: redact(result_text(outcome.result)) }, ...(outcome.images || [])],
            details: { codiscuss: { terminal, ...(edits.length ? { edits } : {}) } },
            isError: Boolean(outcome.result?.error), terminate: terminal };
        } catch (error) {
          if (signal?.aborted) throw error;
          // An uncertain room write is never retried under a new submission: the run ends and the runner reports why.
          const reason = redact(error.message || error);
          ctx.abort();
          return { content: [{ type: 'text', text: reason }], details: { codiscuss: { fatal: reason } }, isError: true, terminate: true };
        }
      },
    });
  }
}
