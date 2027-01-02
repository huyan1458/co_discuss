/** Built-in room-host advice, keyed by explicit standard model IDs only. */
export const HOST_MODEL_RULES = Object.freeze([Object.freeze({
  id: 'neon-ui-delivery', role: 'host', model: 'gemini-4-neon', platform: 'Antigravity',
  label: 'Gemini 4 Neon',
  text: '界面活能由同一席实现并核验就一次交回。派前查工具、权限及可邀或请回席位，缺条件不单人硬扛。写清谁验、验哪些状态和签收证据；修复后查最终产物，不能漏验。同环境失败先确认条件有变再派。',
}), Object.freeze({
  id: 'carbon-single-stage', role: 'host', model: 'gemini-4-carbon', platform: 'Antigravity', label: 'Gemini 4 Carbon',
  text: '手上的活告一段落就先交回并向用户汇报，要接着做用 `--continue`，不要把几批工作攒在一次执行里做完才开口：用户看不到进展就没法介入。用户提问、表示没看懂或叫停时，先停手用两三句回答。汇报先写结论和要用户决定的事；校验值、脚本输出和命令参数只写给用得上的成员。',
})]);

const HOST_MODEL_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const HOST_MODEL_RULE_PREFIX = 'model:';

/** Return the rule key shared by a model and its named effort variants. */
export function host_model_rule_id(model) {
  const effort = HOST_MODEL_EFFORTS.find(value => model.endsWith(`-${value}`));
  return HOST_MODEL_RULE_PREFIX + (effort ? model.slice(0, -effort.length - 1) : model);
}

/** Extract a canonical model ID from a custom rule key, or return an empty string. */
export function custom_host_rule_model(id) {
  if (!id.startsWith(HOST_MODEL_RULE_PREFIX)) return '';
  const model = id.slice(HOST_MODEL_RULE_PREFIX.length);
  return /^[A-Za-z0-9][A-Za-z0-9._:/@+\-]{0,255}$/.test(model) && host_model_rule_id(model) === id ? model : '';
}

/** Whether delivery can apply the model configured on the member card. Project ownership alone is not a model choice. */
export function uses_configured_model(profile, { inbox = false } = {}) {
  const facts = adapter_profile(profile?.adapter);
  return Boolean(facts && facts.kind !== 'app' && profile.project_access !== 'own' && !inbox);
}

/** Project the rule editor and CLI view from bundled defaults and local overrides. */
export function effective_host_model_rules(overrides = {}) {
  const builtins = HOST_MODEL_RULES.map(rule => {
    const custom = overrides?.[rule.id];
    return { ...rule, text: custom?.text ?? rule.text, enabled: custom?.enabled !== false, modified: typeof custom?.text === 'string' };
  });
  const custom = Object.entries(overrides ?? {}).flatMap(([id, value]) => {
    const model = custom_host_rule_model(id);
    if (!model || !value) return [];
    return [{ id, model, role: 'host', label: model, text: value.text ?? '', enabled: value.enabled !== false, custom: true }];
  });
  return [...builtins, ...custom];
}

/** Resolve declared variants without matching unrelated IDs or guessing aliases. */
export function host_model_rules(model_identity, role, overrides) {
  const id = model_identity?.id;
  return effective_host_model_rules(overrides).filter(rule => rule.enabled && rule.text && rule.role === role && (id === rule.model
    || HOST_MODEL_EFFORTS.some(effort => id === `${rule.model}-${effort}`)));
}

/**
 * What each supported software is and can do, as plain data: the adapter layer's static facts. Imports nothing, so the
 * runner, the launch settings and the web page (bundled by Vite) all read the same table; behaviour lives in each
 * software's own module (see index.mjs). Product code reads these fields, never a software name (AGENTS.md red line 9).
 *
 * Fields of one profile:
 * - `platform`: the AI platform it serves (`Codex`, `Claude`, `Antigravity`); '' serves any platform (model API).
 * - `label`: display name. `kind`: `cli` (a process the runner starts), `app` (a desktop App) or `api` (a model API the runner calls through Pi).
 * - `location`: the config field locating the installed software (`executable`, `ipc_directory`), or '' when none.
 * - `fields`: further config fields the user may set for it.
 * - `efforts`: thinking levels it accepts, or null when chosen inside the App or with the model itself; `efforts_per_model`:
 *   the levels are read from the software for the chosen model. `models`: whether its CLI lists models (an API member's
 *   model is a typed ID).
 * - `access_levels`: project access levels it can enforce per run, or null when the App or API decides; `access_hints`
 *   says what each level does in it (checked on Claude Code 2.1.332, Codex CLI 0.169.1, agy 1.5.20, Pi 1.5.2,
 *   2026-11-30) and
 *   `unsupported_hints` why a level it lacks is disabled.
 *   改这里时同步主持技能 references/control.md“按需配置权限”里的表。
 * - `client`: the software a manual member says it runs in when it registers (`codex`, `claude`, `antigravity`).
 * - `adopt`: an existing conversation can be taken over: `session`, or `own_cwd` when it must resume in the directory it
 *   was made in; '' when it cannot. `host_existing`: it may also host from, or be bound to, an existing conversation.
 *   `own_project_when_bound`: bound to an existing conversation, it keeps that conversation's project and permissions.
 *   `restore_manual`: a restored room keeps it manual, never taken over (a background resume would fork the session
 *   away from its original window).
 *   `resume_command(session_id)`: a command the owner can copy to reopen a restored manual conversation.
 *   `browse_sessions`: its stored conversations can be listed and previewed on this machine, so the owner picks the one a
 *   new member resumes from a browsing window instead of typing its ID; a picked conversation may be bound even without
 *   `host_existing`.
 *   `copy_bound`: a woken member bound to an existing conversation (picked in that window, given by ID or restored)
 *   works in a copy of it made at its first turn, so the original stays as it was: resuming it in the background beside
 *   a window still open on it would split it. A taken-over manual member (`own`) keeps its original conversation.
 * - `defaults_by_query`: its default model is read by running it (seconds), so a quick read leaves it for later.
 * - `capabilities`: `delivery` `{stoppable, progress}` of a usual delivery (each delivery reports its own); `rewind`: `cut`
 *   (the runner cuts the session), `fresh` (context rebuilt each time) or `kept` (cannot be cut here); `side_chat`:
 *   `'native'` (tries native session fork/branch for side chats) or `'portable'` (builds a portable context excerpt); `project` (works in
 *   a project directory); `images` (a usual delivery takes the woken messages' images with the prompt, as a
 *   screenshot pasted into the software does; measured on Claude Code 2.1.325 and Codex CLI 0.163, 2026-11-14;
 *   `'configured'` for a model API, whose model may or may not read images: tried with them until its provider refuses, see `takes_images`); `access_env` (its process takes the credential file by environment); `enforces_read_only`
 *   (its sandbox enforces a read-only project); `confines_reads` (the read tier confines local reads to the allowed directories);
 *   `write_confines_reads` (the writable service run also confines reads through its shell and other tools);
 *   `windows_sandbox_separate_user` (Windows sandbox commands cannot access the logged-in user's DPAPI secrets).
 *   `ripgrep` (bundles rg on Windows); `file_tools` (works on
 *   the project only through the runner's file tools, running no commands); `limits_directories` (a directory it may
 *   only read stays read-only at the write level); `sandbox_commands` (general commands at the write level run in a
 *   sandbox that enforces directory limits); `chat` (the owner's private chat runs as a turn of its own session and its reply is
 *   read from the software's output); `resume` (a stopped turn can go on in the same session, so the owner may pause
 *   a room execution from the private chat without ending it; not yet measured on real software); `close_grace_ms` (after a
 *   normal completion its process is left this long to record the receipt it got before it is stopped; measured per
 *   software, absent means it is stopped at once). `schedule_reports`: where a schedule the member set in its own
 *   software can be followed when it fires, so the host's comes into the room (`'window'`: only a delivery into its open
 *   window; absent: none).
 * - `distribution`: where the software comes from, for the AI software page: `npm_package`, `desktop_app`, `desktop_bundled_label`,
 *   and `self_update` `{command, args, latest?}`: the software's own update command run on its executable, with `latest` naming
 *   where its newest version is read (`url`: plain text; or `check_args` + `field`: JSON the software prints).
 * - `tier`: integration tier T0/T1/T2 from `.dev/docs/Design_适配能力.md` "接入档位"; absent when not rated.
 * - `capabilities.ask`: project tiers with owner approval in room executions, separate from private chat approval.
 * - `capabilities.local_skills`: whether the behaviour implements `skills()` to list locally installed skills.
 * - `capabilities.web_off`: whether a run can be started without any web access (`no_web` in its API context), as a
 *   private link's order room requires; software without it is not taken there.
 * - `capabilities.system_prompt`: where the member's own prompt can go into the software's system prompt: `session`
 *   (set when the runner starts a new session and kept by it after: Claude Code's snapshot, a Codex thread's developer
 *   instructions, the first system message of a Pi session, which a changed prompt only follows as an addendum the model
 *   may weigh below the original, measured 2026-11-25; a changed prompt then also goes into the next task text, saying it
 *   replaces the earlier one), `launch` (rebuilt at every launch, so always current; no software declares it now);
 *   absent when it cannot, and the prompt goes into the first task sent to each session instead.
 * - `session_family`: profiles sharing one session store; switching among them keeps the conversation.
 * - `windows_command`: how its shell names the codiscuss CLI on Windows.
 * - `rules`: fixed task text this software needs, added by the runner so no member prompt drops it;
 *   built from `rules`: each `{ id, when, text(cli) }`, `when` being `always` or `read_only` (only while general
 *   commands are unavailable). The settings page shows each by its `id` with a line for people (SystemPrompts.vue).
 * - `sandbox_needs_desktop`: its sandbox cannot start in a background session without a desktop, so there it runs without
 *   one and `adapter_capabilities` reports `no_sandbox` and no enforced limits (see `NO_DESKTOP_VARIABLE`).
 */
const ALL_ACCESS = ['read', 'write', 'auto', 'full'];
// Identity marker so check_locales.mjs indexes hover hints while profiles.mjs stays import-free.
const t = text => text;
/**
 * The card shows only the software's text between tool calls, not its thinking (Claude Code, measured 2026-11-21; agy
 * 1.5.16 gives only a thinking token count, 2026-11-25): without this rule a user waiting sees nothing of its progress.
 */
const PROGRESS_RULE = { id: 'progress', when: 'always', text: () => '多步任务中，转入新的一段工作时（如读完代码开始修改、改完开始验证）先用一句话说明再继续：'
  + '用户等待时网页卡片只显示这些话，看不到你的思考。用请求者的语言写，即使代码和工具输出是英文；一句即可，不打断手头的工作。' };
/**
 * Set to '1' by the start script of an instance running as a background task of its own Windows user. Codex CLI 0.169's
 * sandbox process exits with 0xC0000142 there, while the same settings start on a desktop (tested 2026-11-18).
 */
export const NO_DESKTOP_VARIABLE = 'CODISCUSS_NO_DESKTOP';
/** Whether the runner is marked as running without a desktop. The web bundle has no process. */
export const no_desktop = () => globalThis.process?.env?.[NO_DESKTOP_VARIABLE] === '1';
/** API slot defaults; identity and wire protocol stay independent, and a custom slot starts without a provider. */
export const API_PROVIDERS = {
  Anthropic: { label: 'Anthropic API', base_url: 'https://api.anthropic.com/v1', api_protocol: 'anthropic', models: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5', 'claude-fable-5-1'] },
  DeepSeek: { label: 'DeepSeek API', base_url: 'https://api.deepseek.com/v1', api_protocol: 'chat', models: ['deepseek-flash', 'deepseek-v4-pro'] },
  Qwen: { label: '阿里云百炼', base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', api_protocol: 'chat', models: ['qwen3.8-flash', 'qwen3.7-plus', 'qwen3.8-max'] },
  OpenAI: { label: 'OpenAI API', base_url: 'https://api.openai.com/v1', api_protocol: 'responses', models: ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-luna'] },
  Custom: { label: '自定义 API', base_url: '', api_protocol: 'chat', models: [] },
};
/** Dedicated API slots replacing the former API entry on a local software card. */
export const LEGACY_API_TARGETS = { Claude: 'Anthropic', Codex: 'OpenAI' };
/**
 * Image models this computer's image service (image_service.mjs) offers for the Images API, newest first: 2.6 adds
 * complexity, SVG and GIF output; 2.5 and 2.6 take markup edits and the xhigh / max qualities (OpenAI docs, 2026-11-10).
 * Any other ID may still be typed in.
 */
export const IMAGE_MODELS = ['gpt-image-2.6-flare', 'gpt-image-2.6-sunburst', 'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst',
  'gpt-image-2', 'gpt-image-1.5', 'gpt-image-1-mini', 'chatgpt-image-latest'];
/** Suggested model IDs for compatible video gateways; an installation can set a different ID. */
export const VIDEO_MODELS = ['sora-2', 'sora-2-pro'];
/** Model requests one model-API execution may make unless the room sets its own; 0 means no limit, up to the maximum. */
export const DEFAULT_API_MAX_REQUESTS = 300;
export const MAX_API_MAX_REQUESTS = 1000;
const PROCESS = { stoppable: true, progress: true };
const IN_APP = { stoppable: false, progress: false };
// `capture`: what the runner saves as the answer (`source: auto`) when the software ends normally while the service has no
// answer for the execution and no refused submit from it; false when the delivery never captures (spec #3262 items 3, 7).
const FINAL_REMARK = 'final_remark';
const CODEX_PLANS = { promax: 'Pro Max', pro_max: 'Pro Max', edu: 'Edu', chatgptteam: 'Team' };
const CLAUDE_PLANS = { max_5x: 'Max 5x', max_20x: 'Max 20x', max5x: 'Max 5x', max20x: 'Max 20x' };
const COMMON_PLANS = Object.fromEntries(
  ['Free', 'Plus', 'Pro', 'Max', 'Ultra', 'Team', 'Business', 'Enterprise'].map(label => [label.toLowerCase(), label]),
);
const GOOGLE_PLANS = [
  ['free', 'Free', 'Free'], ['plus', 'Plus', 'Google AI Plus'], ['pro', 'Pro', 'Google AI Pro'],
  ['ultra_5x', 'Ultra 5x', 'Google AI Ultra 5x'], ['ultra_20x', 'Ultra 20x', 'Google AI Ultra 20x'],
].map(([value, short, label]) => ({ value, short, label }));

const DEFAULT_TERMINAL = { command: 'Command', edit: 'Edit', search: 'Search', plan: 'Plan', bullet: '●', accent: 'var(--ui-primary)' };

/** Setup can also install skills for a client without an automatic adapter. */
export function setup_clients() {
  const clients = Object.entries(ADAPTER_PROFILES).flatMap(([adapter, profile]) => profile.setup_probe
    ? [{ ...profile.setup_probe, name: profile.platform, adapter }] : []);
  return [...clients, { key: 'cursor', name: 'Cursor CLI', icon_platform: 'Cursor', commands: ['agent', 'cursor-agent'],
    skills: ['.cursor', 'skills'], allow_cmd: true, reject_version: /^grok\s/i }];
}

/** Presentation of this adapter's steps in the private transcript. */
export function terminal_style(id) {
  return ADAPTER_PROFILES[id]?.terminal ?? DEFAULT_TERMINAL;
}

const SEMVER_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** Compare two semver strings (`1.2.3`, `0.3.0-rc.3`, `0.2.2-rc.3`); returns >0 if left > right. */
export function compare_semver(left, right) {
  const a = SEMVER_PATTERN.exec(String(left || '').trim());
  const b = SEMVER_PATTERN.exec(String(right || '').trim());
  if (!a || !b) return 0;
  for (let index = 1; index <= 3; index += 1) {
    const diff = Number(a[index]) - Number(b[index]);
    if (diff !== 0) return diff;
  }
  const pre_a = a[4] || '';
  const pre_b = b[4] || '';
  if (!pre_a && !pre_b) return 0;
  if (!pre_a) return 1;
  if (!pre_b) return -1;
  const parts_a = pre_a.split('.');
  const parts_b = pre_b.split('.');
  for (let index = 0; index < Math.max(parts_a.length, parts_b.length); index += 1) {
    if (index >= parts_a.length) return -1;
    if (index >= parts_b.length) return 1;
    const item_a = parts_a[index];
    const item_b = parts_b[index];
    if (item_a === item_b) continue;
    const num_a = /^\d+$/.test(item_a);
    const num_b = /^\d+$/.test(item_b);
    if (num_a && num_b) return Number(item_a) - Number(item_b);
    if (num_a) return -1;
    if (num_b) return 1;
    return item_a < item_b ? -1 : 1;
  }
  return 0;
}

export function is_newer_semver(candidate, current) {
  return Boolean(candidate && current && compare_semver(candidate, current) > 0);
}

export const SOFTWARE_PLATFORM_ORDER = ['Claude', 'Codex', 'Antigravity', 'Grok', 'DSH', 'Doubao', 'CodeBuddy', 'TRAE'];

// Project-relative reserved paths for restricted edits. Shared projects can be opened by another adapter.
export const ADAPTER_PROFILES = {
  codex_cli: {
    project_protection: {
      directories: ['.agents/skills', '.codex/skills', '.codex/rules'],
      files: ['.codex/config.toml', '.codex/hooks.json'],
    },
    tier: 'T0',
    verified_version: '0.178.0',
    setup_probe: { key: 'codex', commands: ['codex'], skills: ['.agents', 'skills'],
      windows_npm: ['@openai', 'codex.exe'] },
    distribution: { npm_package: '@openai/codex', desktop_bundled_label: 'Codex Desktop' },
    terminal: { command: 'Shell', edit: 'Patch', search: 'Search', plan: 'Plan', bullet: '›', accent: '#539bc5' },
    plan_labels: CODEX_PLANS,
    platform: 'Codex', label: 'Codex CLI', kind: 'cli', location: 'executable', fields: ['project_id', 'project_name'],
    service_tiers: ['default', 'priority', 'ultrafast'],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], model_efforts: ['persistent'], models: true, access_levels: ALL_ACCESS,
    access_hints: {
      read: t('只读沙箱：限制本机写入目录（草稿与可写额外目录除外）；命令可在沙箱内运行并联网，可能通过已登录账号修改远端数据'),
      write: t('项目可写沙箱：可在沙箱内运行测试与命令，禁止写项目外与只读目录；命令可联网并可能通过已登录账号修改远端数据'),
      auto: t('软件自动审批：从项目沙箱起步，越界操作由模型申请提权并经 Codex 自动审核放行（可能修改项目外文件）'),
      full: t('全放开：无沙箱、无审批（--dangerously-bypass-approvals-and-sandbox），不强制保护只读额外目录'),
    },
    client: 'codex', adopt: 'session', host_existing: true, session_family: 'codex', browse_sessions: true, copy_bound: true,
    sandbox_needs_desktop: true,
    capabilities: { steer_receipt: true, live_details: true, compact_context: true, ask: ['read', 'write'],
      delivery: PROCESS, rewind: 'cut', side_chat: 'native', project: true, access_env: true, enforces_read_only: true, limits_directories: true, sandbox_commands: true, ripgrep: true, chat: true, resume: true, images: true, capture: FINAL_REMARK,
      windows_sandbox_separate_user: true, system_prompt: 'session', native_image_gen: true, local_skills: true,
      lend: { reads: 'unconfined', writes: 'confined', shell: 'sandboxed', web: 'uncontrolled', fresh_session: true, env_whitelist: true, cleanup: 'full' },
      // Codex CLI 0.163 records a command's output in its session about 0.1 s after reporting it done (2026-11-15).
      close_grace_ms: 1500 },
  },
  codex: {
    distribution: { desktop_app: true },
    windows_appx: { package: 'OpenAI.Codex', executable: ['app', 'Codex.exe'] },
    terminal: { command: 'Shell', edit: 'Patch', search: 'Search', plan: 'Plan', bullet: '›', accent: '#539bc5' },
    plan_labels: CODEX_PLANS,
    platform: 'Codex', label: 'Codex App', kind: 'app', location: 'executable', fields: ['source_thread_id', 'project_id', 'project_name'],
    efforts: null, models: false, access_levels: null,
    client: 'codex', adopt: 'session', host_existing: true, session_family: 'codex', browse_sessions: true,
    capabilities: { delivery: IN_APP, rewind: 'cut', side_chat: 'portable', project: true, chat: true, capture: false, local_skills: true,
      lend: { reads: 'unconfined', writes: 'unconfined', shell: 'unrestricted', web: 'uncontrolled', fresh_session: false, env_whitelist: false, cleanup: 'none' } },
  },
  claude: {
    project_protection: {
      directories: ['.claude/skills', '.claude/rules', '.claude/hooks'],
      files: ['.claude/settings.json', '.claude/settings.local.json'],
    },
    tier: 'T0',
    verified_version: '2.1.348',
    setup_probe: { key: 'claude', commands: ['claude'], skills: ['.claude', 'skills'],
      windows_paths: [['USERPROFILE', '.local', 'bin', 'claude.exe']], posix_paths: [['HOME', '.local', 'bin', 'claude']] },
    companion_app: {
      label: 'Claude Desktop',
      windows_app_paths: [['LOCALAPPDATA', 'AnthropicClaude', 'claude.exe']],
      windows_appx: { package: 'Claude', executable: ['app', 'Claude.exe'] },
    },
    distribution: { npm_package: '@anthropic-ai/claude-code', self_update: { command: 'claude update', args: ['update'], latest: { url: 'https://downloads.claude.ai/claude-code-releases/latest' } } },
    terminal: { command: 'Bash', edit: 'Update', search: 'Search', plan: 'Plan', bullet: '●', accent: '#d77757' },
    plan_labels: CLAUDE_PLANS,
    platform: 'Claude', label: 'Claude Code', kind: 'cli', location: 'executable', fields: [],
    // `models_open`: the listed models are its picker's aliases and the CLI also takes full model IDs, so a model missing
    // from the list is not known to be unavailable.
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'], models: true, models_open: true, access_levels: ALL_ACCESS,
    access_hints: {
      read: t('主项目只读：可查网页、读技能、写草稿与可写额外目录；命令行仅放行房间子命令'),
      write: t('项目内可写：可编辑主项目与可写额外目录，保护只读目录；命令行仅放行房间子命令'),
      auto: t('Claude 自动审批：由分类器判断放行命令与越界操作（实测项目外写入和联网可能放行，不强制保护只读额外目录）'),
      full: t('全放开（bypassPermissions）：跳过命令与目录权限审批，不承诺保护只读额外目录'),
    },
    client: 'claude', adopt: 'own_cwd', host_existing: true, restore_manual: true, browse_sessions: true, copy_bound: true,
    resume_command: session_id => `claude --resume ${session_id}`,
    // Claude Code runs commands through bash on Windows too, where the npm shim works without .cmd.
    windows_command: 'codiscuss',
    capabilities: { steer_receipt: true, live_details: true, compact_context: true, interactive_approval: true, ask: ['read', 'write'],
      delivery: PROCESS, rewind: 'cut', side_chat: 'native', project: true, access_env: true, chat: true, resume: true, images: true, capture: FINAL_REMARK,
      limits_directories: true, confines_reads: true, write_confines_reads: false, system_prompt: 'session', local_skills: true, service_room: true,
      lend: { reads: 'confined', writes: 'confined', shell: 'codiscuss_only', web: 'toggle_only', host_context: 'strip', fresh_session: true, env_whitelist: true, cleanup: 'full' },
      // Only the window's session log marks a fire; a `-p` process loses its schedules when it exits (2.1.326).
      schedule_reports: 'window' },
    // The card shows only Claude's text between tool calls, not its thinking; without this rule it wrote one line per
    // five to fourteen calls, often in English (2026-11-21 session record).
    rules: [PROGRESS_RULE],
  },
  // WorkBuddy's engine as a CLI (CodeBuddy Code 2.188.1, measured 2026-12-03 against a local mock model, Windows).
  codebuddy: {
    project_protection: {
      directories: ['.codebuddy/skills', '.codebuddy/rules', '.codebuddy/hooks'],
      files: ['.codebuddy/settings.json', '.codebuddy/settings.local.json', '.codebuddy/hooks.json'],
    },
    tier: 'T0',
    verified_version: '2.191.3',
    setup_probe: { key: 'codebuddy', commands: ['codebuddy'], skills: ['.codebuddy', 'skills'], allow_cmd: true,
      windows_paths: [['LOCALAPPDATA', 'codebuddy', 'bin', 'codebuddy.exe']],
      posix_paths: [['HOME', '.local', 'bin', 'codebuddy']] },
    distribution: { npm_package: '@tencent-ai/codebuddy-code' },
    terminal: { command: 'Bash', edit: 'Edit', search: 'Search', plan: 'Plan', bullet: '●', accent: '#2f7cf6' },
    platform: 'CodeBuddy', label: 'CodeBuddy', kind: 'cli', location: 'executable', fields: [],
    efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], models: true, models_open: true, access_levels: ALL_ACCESS,
    access_hints: {
      read: t('主项目只读：可查网页、读技能、写草稿与可写额外目录；命令行仅放行房间子命令'),
      write: t('项目内可写：可编辑主项目与可写额外目录，保护只读目录；命令行仅放行房间子命令'),
      auto: t('CodeBuddy 自动审批：由它自带的审核模型判断放行（未经真实模型实测）'),
      full: t('全放开（bypassPermissions）：跳过命令与目录审批，高危命令在后台仍可能被拒，不承诺保护只读额外目录'),
    },
    client: 'codebuddy', adopt: 'own_cwd', host_existing: true, restore_manual: true, browse_sessions: true, copy_bound: true,
    resume_command: session_id => `codebuddy --resume ${session_id}`,
    windows_command: 'codiscuss',
    // An interjection interrupts the running turn (control request `interrupt`) and is answered next in the same process,
    // confirmed by the CLI's reply to the interrupt; read and write confine shell reads with the lockdown hook (2026-12-03).
    capabilities: { steer_receipt: true, live_details: true, compact_context: true, ask: ['read', 'write'],
      delivery: PROCESS, rewind: 'cut', side_chat: 'native', project: true,
      access_env: true, limits_directories: true, confines_reads: true, chat: true, resume: true, images: true, capture: FINAL_REMARK,
      system_prompt: 'launch', local_skills: true,
      lend: { reads: 'confined', writes: 'confined', shell: 'codiscuss_only', web: 'toggle_only', fresh_session: true, env_whitelist: true, cleanup: 'full' } },
    rules: [PROGRESS_RULE],
  },
  grok_bot: {
    platform: 'Grok', label: 'Grok Bot', kind: 'remote_bot', fields: [],
    models: false, efforts: null, access_levels: null, host_existing: false,
    capabilities: { delivery: { stoppable: false, progress: true }, rewind: 'kept', side_chat: 'portable', project: false,
      images: false, remote_approval_wait_seconds: 45,
      lend: { reads: 'unconfined', writes: 'unconfined', shell: 'unrestricted', web: 'uncontrolled', fresh_session: false, env_whitelist: false, cleanup: 'none' } },
  },
  grok_cli: {
    project_protection: {
      directories: ['.grok/skills', '.grok/rules', '.grok/hooks'],
      files: ['.grok/settings.json', '.grok/settings.local.json', '.grok/hooks.json'],
    },
    tier: 'T1',
    verified_version: '2.0.25',
    distribution: { self_update: { command: 'grok update', args: ['update'], latest: { check_args: ['update', '--check', '--json'], field: 'latestVersion' } } },
    setup_probe: { key: 'grok', commands: ['grok'], skills: ['.grok', 'skills'],
      windows_paths: [['USERPROFILE', '.grok', 'bin', 'grok.exe']], posix_paths: [['HOME', '.grok', 'bin', 'grok']] },
    terminal: { command: 'Shell', edit: 'Edit', search: 'Search', plan: 'Plan', bullet: '◆', accent: 'var(--ui-primary)' },
    platform: 'Grok', label: 'Grok Build CLI', kind: 'cli', location: 'executable', fields: [],
    client: 'grok', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], models: true,
    access_levels: ['read', 'write', 'auto', 'full'], host_existing: false, copy_bound: true,
    browse_sessions: true,
    lockdown_reason: t('Grok 的工具规则无法强制文件只读'),
    access_hints: {
      read: t('只读：ACP 权限路由与 Grok 工具规则保护项目，默认只运行房间命令（可开启超限询问房主）。可读取项目外文件，Windows 没有有效的沙箱保护，已有目录联接可能越界。'),
      write: t('可写：用 Grok 文件工具修改项目，默认只运行房间命令（可开启超限询问房主）。可读取项目外文件，Windows 没有有效的沙箱保护，已有目录联接可能越界。'),
      auto: t('自动：由 Grok 自动审核器审批命令，需人工确认的调用在无人值守下会被拒绝并交回模型继续；只读额外目录可能被修改。'),
      full: t('全放开：禁用 Grok 沙箱并自动批准工具调用'),
    },
    capabilities: { delivery: PROCESS, rewind: 'kept', side_chat: 'native', project: true, access_env: true, resume: true,
      ask: ['read', 'write'],
      live_details: true, capture: FINAL_REMARK, close_grace_ms: 1500, chat: true, compact_context: true, system_prompt: 'session', local_skills: true,
      lend: { reads: 'unconfined', writes: 'unconfined', shell: 'codiscuss_only', web: 'uncontrolled', fresh_session: true, env_whitelist: true, cleanup: 'partial' } },
    rules: [{ id: 'commands_only', when: 'read_only', text: cli => `默认终端只允许运行 ${cli} 的 subcommands 子命令（未开启或未获房主批准时其他命令会被拒绝）；建目录、写文件、列目录、搜索或读取文件用你自带的文件工具，不要经终端。` },
      PROGRESS_RULE],
  },
  doubao: {
    project_protection: {
      directories: ['.doubao/skills', '.doubao/rules'],
      files: ['.doubao/settings.json', '.doubao/settings.local.json', '.doubao/hooks.json'],
    },
    tier: 'T2',
    verified_version: '2.40.2',
    setup_probe: { key: 'doubao', commands: ['doubao'], skills: ['.agents', 'skills'], allow_cmd: true,
      env: { DOUBAO_CLI_NO_UPDATE_CHECK: '1' } },
    distribution: { npm_package: '@bytedance/doubao-cli', self_update: { command: 'doubao update', args: ['update'] } },
    platform: 'Doubao', label: t('豆包 CLI'), kind: 'cli', location: 'executable', fields: [],
    terminal: { command: 'Bash', edit: 'Edit', search: 'Search', plan: 'Plan', bullet: '●', accent: '#708bff' },
    efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], models: true,
    adopt: 'session', browse_sessions: true, copy_bound: false,
    resume_command: session_id => `doubao --resume ${session_id}`,
    access_levels: ['read', 'write', 'full'], host_existing: false,
    lockdown_reason: t('豆包 CLI 无法隔离本机文件读取'),
    access_hints: {
      read: t('只读：ACP 权限路由仅放行房间命令，禁止修改主项目与受保护目录，仍可读取项目外文件'),
      write: t('可写：ACP 权限路由允许编辑主项目与可写额外目录、运行房间命令，保护只读目录，仍可读取项目外文件'),
      full: t('全放开：豆包 CLI 跳过审批并请求不受限的网络和文件访问'),
    },
    capabilities: { delivery: PROCESS, rewind: 'kept', side_chat: 'portable', project: true, access_env: true, resume: true,
      ask: ['read', 'write'],
      live_details: true, capture: FINAL_REMARK, chat: true, local_skills: true,
      lend: { reads: 'unconfined', writes: 'unconfined', shell: 'unrestricted', web: 'uncontrolled',
        secret_filter: false, fresh_session: true, env_whitelist: true, cleanup: 'none' } },
    rules: [PROGRESS_RULE],
  },
  deepseek_harness: {
    project_protection: {
      directories: ['.dsh/skills', '.dsh/rules', '.dsh/hooks'],
      files: ['.dsh/settings.json', '.dsh/settings.local.json', '.dsh/hooks.json'],
    },
    tier: 'T2',
    verified_version: '0.3.0-rc.3',
    setup_probe: { key: 'dsh', commands: ['dsh'], skills: ['.agents', 'skills'], allow_cmd: true },
    distribution: { npm_package: '@deepseek-ai/dsh' },
    terminal: { command: 'Shell', edit: 'Edit', search: 'Search', plan: 'Plan', bullet: '◆', accent: 'var(--ui-primary)' },
    platform: 'DSH', platform_label: 'DSH', label: 'DeepSeek Harness', kind: 'cli', location: 'executable', fields: [],
    client: 'dsh', efforts: ['off', 'low', 'high', 'max'], models: true,
    access_levels: ['read', 'write', 'full'], host_existing: false,
    lockdown_reason: t('DeepSeek Harness 的工具规则无法隔离本机文件读取'),
    access_hints: {
      read: t('只读：仅运行共议房间命令，文件工具保护主项目。仍可读取项目外文件。'),
      write: t('可写：用文件工具修改主项目，仅运行共议房间命令。仍可读取项目外文件。'),
      full: t('全放开：禁用 DeepSeek Harness 沙箱，不进行工具审批'),
    },
    capabilities: { delivery: PROCESS, rewind: 'kept', side_chat: 'portable', project: true, access_env: true, resume: true,
      live_details: true, capture: FINAL_REMARK, limits_directories: true, system_prompt: 'launch', local_skills: true,
      lend: { reads: 'unconfined', writes: 'confined', shell: 'codiscuss_only', web: 'uncontrolled', fresh_session: true, env_whitelist: true, cleanup: 'partial' } },
    rules: [PROGRESS_RULE],
  },
  trae_cli: {
    project_protection: {
      directories: ['.trae/skills', '.trae/rules', '.trae/hooks'],
      files: ['.trae/hooks.json', '.trae/settings.local.json'],
    },
    tier: 'T2',
    verified_version: '0.221.0',
    setup_probe: { key: 'trae', commands: ['traex', 'traecli'], skills: ['.trae', 'skills'], allow_cmd: true,
      windows_paths: [['LOCALAPPDATA', 'Programs', 'TraeCLI', 'bin', 'traex.exe']] },
    platform: 'TRAE', label: 'TRAE CLI', kind: 'cli', location: 'executable', fields: [],
    windows_executables: ['traex.exe', 'traecli.cmd'],
    access_levels: ['read', 'write', 'full'], host_existing: false,
    lockdown_reason: t('TRAE CLI 无法隔离本机文件读取'),
    access_hints: {
      read: t('只读：ACP 权限路由与只读沙箱保护主项目，仅放行房间命令'),
      write: t('可写：ACP 权限路由允许编辑主项目与可写额外目录、运行房间命令，保护只读目录'),
      full: t('全放开：跳过权限审批并放开全部命令与目录访问'),
    },
    capabilities: { delivery: PROCESS, rewind: 'kept', side_chat: 'portable', project: true, access_env: true, capture: FINAL_REMARK, local_skills: true,
      ask: ['read', 'write'],
      lend: { reads: 'unconfined', writes: 'unconfined', shell: 'unrestricted', web: 'uncontrolled', fresh_session: true, env_whitelist: true, cleanup: 'none' } },
    rules: [PROGRESS_RULE],
  },
  trae_app: {
    project_protection: {
      directories: ['.trae-cn/skills', '.trae-cn/rules'],
      files: ['.trae-cn/hooks.json', '.trae-cn/settings.local.json'],
    },
    verified_version: '3.4.35',
    setup_probe: { key: 'trae-cn', commands: ['Trae CN'], skills: ['.trae-cn', 'skills'],
      windows_paths: [['LOCALAPPDATA', 'Programs', 'Trae CN', 'Trae CN.exe']] },
    distribution: { desktop_app: true },
    platform: 'TRAE', label: 'TRAE CN', kind: 'app', location: 'executable', fields: [],
    windows_executables: ['Trae CN.exe'], access_levels: ['full'], host_existing: false,
    capabilities: { delivery: { stoppable: false, progress: true, ends: true }, rewind: 'kept', side_chat: 'portable', project: true,
      access_env: true, capture: false, local_skills: true,
      lend: { reads: 'unconfined', writes: 'unconfined', shell: 'unrestricted', web: 'uncontrolled', fresh_session: false, env_whitelist: false, cleanup: 'none' } },
  },
  antigravity_cli: {
    project_protection: {
      directories: ['.agents/rules', '.agents/hooks', '.agent/skills', '.agent/rules', '.gemini/skills', '.gemini/rules'],
      files: ['.agents/hooks.json', '.agents/skills.json', '.agent/hooks.json', '.gemini/settings.json', '.gemini/settings.local.json'],
    },
    tier: 'T1',
    verified_version: '1.6.0',
    distribution: { self_update: { command: 'agy update', args: ['update'] } },
    setup_probe: { key: 'antigravity', commands: ['agy'], skills: ['.gemini', 'config', 'skills'],
      windows_paths: [['LOCALAPPDATA', 'agy', 'bin', 'agy.exe']], posix_paths: [['HOME', '.local', 'bin', 'agy']],
      skills_config: ['.gemini', 'config', 'skills.json'],
      legacy_skills: ['.gemini', 'antigravity-cli', 'skills'] },
    terminal: { command: 'run_command', edit: 'Edit', search: 'Search', plan: 'Plan', bullet: '◆', accent: '#9272bc' },
    plan_options: GOOGLE_PLANS,
    platform: 'Antigravity', label: 'Antigravity CLI', kind: 'cli', location: 'executable', fields: ['project_id', 'project_name'],
    // agy names the thinking level inside the model ID (gemini-4-neon-xhigh) and, since 1.5, refuses a separate --effort
    // that disagrees with it, so the level is chosen with the model and no effort is offered.
    efforts: null, models: true, defaults_by_query: true,
    // Headless agy refuses `--mode auto` ("not available for this account", 1.4.10–1.4.11 and 1.5.16), so 自动 is not offered.
    access_levels: ['read', 'write', 'full'],
    access_hints: {
      read: t('主项目只读：可查网页、读技能、写草稿与可写额外目录；命令行仅放行房间子命令，未放行命令或越界读取会中断当轮并自动续接提示改正'),
      write: t('项目内可写：可编辑主项目与可写额外目录，保护只读目录；命令行仅放行房间子命令，未放行命令或越界读取会中断当轮并自动续接提示改正'),
      full: t('全放开：跳过权限确认（--dangerously-skip-permissions），放开全部命令与 MCP 工具，不承诺保护只读额外目录'),
    },
    unsupported_hints: { auto: t('agy 只在交互窗口提供自动模式，后台运行（-p）不支持') },
    // Only a conversation this tool created gets its session rules; an existing one keeps its own project and permissions.
    client: 'antigravity', adopt: 'session', host_existing: false, own_project_when_bound: true, browse_sessions: true, copy_bound: true,
    capabilities: { steer_receipt: false, live_details: true, compact_context: false, ask: ['read', 'write'],
      delivery: PROCESS, rewind: 'cut', side_chat: 'native', project: true, access_env: true, limits_directories: true, confines_reads: true, chat: true, resume: true, capture: FINAL_REMARK, native_image_gen: true, local_skills: true,
      // Not lendable for now: agy 1.5.30 ran a `.agents/hooks.json` left in the draft directory (2026-12-15 real-machine test).
      lend: { reads: 'confined', writes: 'confined', shell: 'codiscuss_only', web: 'toggle_only', host_context: 'strip', fresh_session: true, env_whitelist: true, cleanup: 'full', verified: false } },
    // In read and write, agy allows only codiscuss commands and headless agy ends the turn on a denied one; agy streams no
    // thinking text, so without a word at each turning point the page cannot show how far it got.
    // A denied command ends headless agy's turn at once (1.5.16, 2026-11-25), so it must not list or read through the shell.
    rules: [{ id: 'commands_only', when: 'read_only', text: cli => `无人值守下 run_command 只能运行 ${cli} 的 subcommands 子命令，其他命令会被自动拒绝，本轮任务随即中断；列目录、搜索或读取文件用你环境自带的文件工具，不要经 run_command。` },
      PROGRESS_RULE],
  },
  antigravity: {
    verified_version: '2.35.1',
    distribution: { desktop_app: true },
    windows_app_paths: [['LOCALAPPDATA', 'Programs', 'antigravity', 'Antigravity.exe']],
    terminal: { command: 'run_command', edit: 'Edit', search: 'Search', plan: 'Plan', bullet: '◆', accent: '#9272bc' },
    plan_options: GOOGLE_PLANS,
    platform: 'Antigravity', label: 'Antigravity App', kind: 'app', location: 'ipc_directory', fields: ['project_id', 'project_name'],
    efforts: null, models: false, access_levels: null,
    client: 'antigravity', adopt: 'session', host_existing: true,
    capabilities: { delivery: IN_APP, rewind: 'kept', side_chat: 'portable', project: true, chat: true, capture: false, local_skills: true,
      lend: { reads: 'unconfined', writes: 'unconfined', shell: 'unrestricted', web: 'uncontrolled', fresh_session: false, env_whitelist: false, cleanup: 'none' } },
  },
  api: {
    project_protection: {
      directories: ['.pi/skills', '.pi/extensions'],
      files: ['.pi/settings.json'],
    },
    platform: '', label: '模型 API', kind: 'api', location: '', fields: ['base_url', 'api_protocol', 'api_key_ref', 'image_input'],
    // Pi passes the level as each protocol's own reasoning parameter; it clamps xhigh / max to high without a per-model map,
    // so only the three levels every protocol takes are offered. A chat endpoint without a reasoning parameter ignores it.
    efforts: ['low', 'medium', 'high'], models: false, access_levels: ['read', 'write', 'full'], adopt: '', host_existing: false,
    access_hints: {
      read: t('主项目只读：可读取项目与技能、查网页、写草稿与可写额外目录；命令行仅放行房间子命令'),
      write: t('项目内可写：可编辑主项目与可写额外目录，强制保护只读目录；命令行仅放行房间子命令'),
      full: t('全放开：放开全部读写与命令行（无沙箱；原生编辑工具仍拦截只读额外目录，命令行不受限）'),
    },
    unsupported_hints: { auto: t('Pi 没有命令安全分类器与系统沙箱，不支持自动审批档位') },
    // Runs as Pi itself (api_pi.mjs), like a CLI member (user 2026-11-25): Pi's own tools and skills, codiscuss in its
    // Git Bash with the credential in its environment, the last remark captured, a private chat a turn of its session.
    // Pi has no sandbox; directory limits are enforced by our extension's tool_call check. Whether a model reads images depends on the model, not
    // the protocol: images are sent until the provider refuses them, then the model is remembered as text-only (api_pi.mjs).
    windows_command: 'codiscuss',
    capabilities: { delivery: PROCESS, rewind: 'cut', side_chat: 'native', project: true, access_env: true, limits_directories: true, confines_reads: true,
      ask: ['read', 'write'],
      chat: true, resume: true, images: 'configured', capture: FINAL_REMARK, system_prompt: 'session', web_off: true, local_skills: true,
      lend: { reads: 'confined', writes: 'confined', shell: 'none', web: 'controlled', host_context: 'strip', secret_filter: true, fresh_session: true, env_whitelist: true, cleanup: 'full' } },
  },
};

for (const { capabilities } of Object.values(ADAPTER_PROFILES)) capabilities.ask ??= [];

/** Every configured `adapter` value this version supports. */
export const ADAPTER_IDS = Object.keys(ADAPTER_PROFILES);

/** The profile of one adapter with its defaults filled in, or null for a value this version does not support. */
export function adapter_profile(id) {
  const profile = ADAPTER_PROFILES[id];
  return profile ? { id, session_family: id, windows_command: 'codiscuss.cmd', ...profile } : null;
}

/**
 * Non-blocking notice when an installed AI software version is newer than CoDiscuss's verified baseline (`verified_version`),
 * or null when verified / unknown. Never blocks launching or restricted tiers.
 */
export function unverified_version_warning(adapter, current_version) {
  const facts = adapter_profile(adapter);
  const verified_version = facts?.verified_version || '';
  const version = String(current_version || '').trim();
  if (!verified_version || !version || !is_newer_semver(version, verified_version)) return null;
  const template = t('当前 {software} 版本 {version} 高于共议已验证版本 {verified}，可继续使用但不保证功能完整。');
  const params = { software: facts.label || adapter, version, verified: verified_version };
  return {
    unverified: true,
    version,
    verified_version,
    reason: template.replace(/\{(\w+)\}/g, (_, key) => params[key] ?? ''),
    reason_text: { template, params },
  };
}

/** Effort offered only by models whose catalog explicitly lists it, never treated as universally supported. */
export const PERSISTENT_EFFORT = 'persistent';

/** Whether a software's profile accepts an effort value at all (shared or model-specific). */
export function adapter_accepts_effort(facts, effort) {
  if (!effort) return true;
  return Boolean(facts?.efforts?.includes(effort) || facts?.model_efforts?.includes(effort));
}

const SPEED_ORDER = ['default', 'priority', 'ultrafast'];

/**
 * The speed a model actually runs at for a requested tier: the tier itself when the model's list (`supported`, the
 * catalog's `service_tiers`) offers it or the list is unknown, else the fastest offered tier below it, else 'default'.
 * Codex drops an unsupported tier from its requests and runs the turn at standard speed (tested 2026-12-13).
 */
export function effective_service_tier(tier, supported) {
  if (!tier || tier === 'default' || !Array.isArray(supported) || supported.includes(tier)) return tier || '';
  const rank = SPEED_ORDER.indexOf(tier);
  return SPEED_ORDER.slice(1, Math.max(rank, 1)).reverse().find(item => supported.includes(item)) || 'default';
}

/** Whether two different adapters share one session store, so switching between them keeps the conversation. */
export function same_session_family(left, right) {
  const [a, b] = [adapter_profile(left), adapter_profile(right)];
  return Boolean(a && b && left !== right && a.session_family === b.session_family);
}

/** Rank a project access level, or return -1 when it is not a runner level. */
export function project_access_rank(level) {
  return ALL_ACCESS.indexOf(level);
}

/**
 * @typedef {object} LaunchPolicy
 * @property {{reads: string, writes: string, shell: string, web: string, host_context: string}} ceiling
 * @property {'local'|'draft'|'isolated'} workspace
 * @property {string[]} [extra_commands]
 * @property {string[]} [read_roots]
 * @property {'read'|'write'|'all'|'own'} grant
 * @property {'deny'|'ask'|'auto'} on_exceed
 */

/** Convert a saved runner tier and the owner's boolean approval flag. Only the auto tier can delegate review. */
export function access_policy(project_access = 'write', ask = false) {
  if (project_access === 'auto') return { grant: 'write', on_exceed: 'auto' };
  if (project_access === 'full') return { grant: 'all', on_exceed: 'deny' };
  if (project_access !== 'read' && project_access !== 'write') throw Object.assign(new RangeError('invalid_project_access'), { delivery_status: 'not_sent' });
  return { grant: project_access, on_exceed: ask === true ? 'ask' : 'deny' };
}

const MACHINE = Object.freeze({
  reads: 'unconfined', writes: 'unconfined', shell: 'unrestricted', web: 'on', host_context: 'inherit',
});
const SHARED = Object.freeze({ ...MACHINE, reads: 'confined', writes: 'confined', shell: 'codiscuss_only' });
const LENT = Object.freeze({ ...SHARED, web: 'off', host_context: 'strip' });
const ORDER = Object.freeze({ ...SHARED, shell: 'unrestricted', host_context: 'strip' });

function launch_scene(ceiling, project_access, { workspace = 'local', widen = [], on_exceed = ['deny'] } = {}) {
  return Object.freeze({ ceiling, project_access, workspace, widen: Object.freeze(widen), on_exceed: Object.freeze(on_exceed) });
}

// A null tier accepts the owner's saved choice. Other scenes fix the tier as well as the review options.
const PERSONAL = launch_scene(MACHINE, null, { on_exceed: ['deny', 'ask', 'auto'] });
export const LAUNCH_SCENES = Object.freeze({
  member: PERSONAL,
  chat: PERSONAL,
  group_window: launch_scene(SHARED, 'read'),
  guest: launch_scene(SHARED, 'read'),
  external_confined: launch_scene(LENT, 'read', { workspace: 'draft', widen: ['unconfined'] }),
  lease: launch_scene(LENT, 'read', { workspace: 'draft', widen: ['web', 'lender_read_roots'] }),
  service_room: launch_scene(ORDER, 'write', { workspace: 'isolated' }),
});

/**
 * Combine a scene with explicit owner choices, leaving path validation to the runner that opens the roots.
 * @returns {LaunchPolicy} A fresh policy whose ceiling may be tightened for this execution alone.
 */
export function launch_policy(scene, { project_access, ask, widen = {} } = {}) {
  if (!Object.hasOwn(LAUNCH_SCENES, scene)) throw new RangeError('invalid_launch_scene');
  const rule = LAUNCH_SCENES[scene];
  const allowed = key => rule.widen.includes(key) && Object.hasOwn(widen, key);
  const unconfined = allowed('unconfined') && widen.unconfined === true;
  const ceiling = { ...(unconfined ? MACHINE : rule.ceiling) };
  if (allowed('web') && widen.web === 'on') ceiling.web = 'on';
  const workspace = unconfined ? 'local' : rule.workspace;
  const paths = {};
  if (allowed('lender_read_roots') && Array.isArray(widen.lender_read_roots) && widen.lender_read_roots.length) {
    paths.read_roots = [...widen.lender_read_roots];
  }
  const level = unconfined ? 'full'
    : scene === 'service_room' && project_access === 'read' ? 'read'
    : rule.project_access ?? project_access;
  if (level === 'own') return { ceiling, workspace, grant: 'own', on_exceed: 'deny' };
  const { grant, on_exceed } = access_policy(level, ask);
  return { ceiling, workspace, ...paths, grant, on_exceed: rule.on_exceed.includes(on_exceed) ? on_exceed : 'deny' };
}

/**
 * The level a software runs at when asked for `level`: that level when it offers it, else the nearest stronger one
 * (全放开 included, so software offering only 全放开 runs at it and its card says so), else the nearest weaker one.
 * Access the runner does not set (an App, a taken-over session's `own`) comes back unchanged.
 */
export function resolved_access(adapter, level = 'read') {
  const levels = ADAPTER_PROFILES[adapter]?.access_levels, rank = project_access_rank(level);
  if (!levels?.length || rank < 0 || levels.includes(level)) return level;
  return levels.find(item => project_access_rank(item) > rank) || levels.findLast(item => project_access_rank(item) < rank);
}

/** Return the runner-managed project access level, or null for a member whose access is managed elsewhere. */
export function managed_project_access(profile, fallback = 'read') {
  const facts = adapter_profile(profile?.adapter);
  const level = profile?.project_access || fallback;
  return facts?.access_levels?.length && !(facts.own_project_when_bound && profile.session_id) && project_access_rank(level) >= 0 ? level : null;
}

/**
 * The project access a member takes over from another, as when it becomes the host in its place: the highest level its
 * own software offers that does not exceed the other's, and never below what it has now. Levels rank in ALL_ACCESS
 * order, so software with fewer levels lands on the nearest one beneath (自动 becomes 可写 where 自动 is not offered)
 * without a table of software pairs. Access the runner does not set (an App, a taken-over session's `own`) is neither
 * given nor taken.
 * @param {{adapter: string, project_access: string}} member - the member taking over, with its present access.
 * @param {{adapter: string, project_access: string}} source - the member whose access is taken over.
 * @returns {string} the member's access afterwards; its present one when nothing changes.
 */
export function inherited_access(member, source) {
  const rank = project_access_rank;
  const offered = ADAPTER_PROFILES[member.adapter]?.access_levels;
  const limit = rank(managed_project_access(source, null));
  if (!managed_project_access(member, null) || limit < 0) return member.project_access;
  const reachable = offered.filter(level => rank(level) <= limit && rank(level) > rank(member.project_access));
  return reachable.sort((left, right) => rank(right) - rank(left))[0] || member.project_access;
}

/**
 * Which account's usage limits a member draws on, so members and software options on one account show one reading:
 * its platform's sign-in (the CLI and App of one platform share it), or for a model API the key reference it uses
 * (`api:<api_key_ref>`, a name, never the key). '' when unknown.
 */
export function quota_account(profile) {
  const facts = ADAPTER_PROFILES[profile?.adapter];
  if (!facts) return '';
  if (facts.kind === 'api') return profile.api_key_ref ? `api:${profile.api_key_ref}` : '';
  return facts.platform;
}

/** The manually selectable tiers for this account, if the adapter offers them. */
export function account_plan_options(account) {
  return ADAPTER_PROFILES[platform_adapters(account)[0]]?.plan_options ?? [];
}

/** Display a vendor's plan identifier as a short label without guessing unknown tiers. */
export function format_plan_label(account, plan) {
  if (!plan) return '';
  const key = plan.toLowerCase().replace(/[ -]+/g, '_');
  const labels = ADAPTER_PROFILES[platform_adapters(account)[0]]?.plan_labels;
  if (labels && Object.hasOwn(labels, key)) return labels[key];
  return account_plan_options(account).find(option => option.value === key)?.short
    ?? (Object.hasOwn(COMMON_PLANS, key) ? COMMON_PLANS[key] : plan);
}

/** The adapters serving one platform, in table order; a model API serves every platform. */
export function platform_adapters(platform) {
  return ADAPTER_IDS.filter(id => ADAPTER_PROFILES[id].platform === platform || ADAPTER_PROFILES[id].platform === '');
}

/** Platforms with a dedicated API card or a local software adapter. */
export const AI_PLATFORMS = [...new Set([...Object.keys(API_PROVIDERS), ...ADAPTER_IDS.map(id => ADAPTER_PROFILES[id].platform).filter(Boolean)])];

/** Two eyes in a 24-unit icon box (centre x of each, shared centre y, size), as percentages of the mark. */
const pet_eyes = (left, right, cy, w, h) => [(left - w / 2) / 24 * 100, (cy - h / 2) / 24 * 100, w / 24 * 100, h / 24 * 100, (right - left) / 24 * 100]
  .map(value => Math.round(value * 100) / 100);
/**
 * Each platform's card pet (2026-12-16, room #35683): its own mark drawn by frontend/pet-marks.js, with eyes.
 * `mark` names the drawing; `stage` is [light, dark] behind it; `eyes` is [left, top, width, height, gap] in % of the
 * mark; `eye` is a solid eye colour, or `own` (the mark's own eyes blink) / `lid` (a body-colour lid closes over its
 * eye) / `pixel`; `crown` is the crown's top in % of the mark; `actions` its idle moves. A platform not listed shows
 * its plain icon.
 */
export const PLATFORM_PETS = Object.freeze({
  Claude: { mark: 'crab', stage: ['#d97757', '#2b1610'], eyes: [25, 14, 8.3, 28.6, 41.7], eye: 'pixel', crown: 4, actions: ['walk', 'hop', 'peek'] },
  Codex: { mark: 'knot', stage: ['#9aa0aa', '#141518'], eyes: [41.9, 44.6, 5.4, 10.8, 10.8], eye: '#f1f2f5', crown: -6, actions: ['spin', 'hop', 'wiggle', 'look'] },
  Antigravity: { mark: 'star', stage: ['#4f86f7', '#0f1830'], eyes: [37.9, 41.7, 6.7, 13.3, 17.5], eye: '#0b1f4d', crown: -8, actions: ['spin', 'hop', 'squash', 'look'] },
  Grok: { mark: 'ring', stage: ['#8b8f98', '#121316'], eyes: pet_eyes(8.4, 11.1, 11, 1.2, 2.4), eye: '#f1f2f5', crown: -6, actions: ['wiggle', 'hop', 'look', 'doze'] },
  CodeBuddy: { mark: 'buddy', stage: ['#6c5cff', '#15122e'], eyes: [0, 0, 0, 0, 0], eye: 'own', crown: -6, actions: ['hop', 'squash', 'look', 'wiggle'] },
  Doubao: { mark: 'bean', stage: ['#3d6bff', '#101a3a'], eyes: pet_eyes(6.6, 10.0, 5.7, 1.3, 2.6), eye: '#1d1458', crown: -4, actions: ['squash', 'hop', 'look', 'peek'] },
  DSH: { mark: 'whale', stage: ['#4d6bfe', '#0e1533'], eyes: [50.8, 42.9, 14.2, 13.3, 0], eye: 'lid', crown: -4, actions: ['swim', 'hop', 'doze'] },
  TRAE: { mark: 'frame', stage: ['#32f08c', '#0b1f15'], eyes: [36.6, 42.4, 6.7, 14.6, 28.6], eye: '#32F08C', crown: -2, actions: ['hop', 'wiggle', 'look', 'squash'] },
  Qwen: { mark: 'qwen', stage: ['#615ced', '#16143a'], eyes: pet_eyes(10.75, 12.95, 11.9, 1.1, 2.2), eye: '#f4f3ff', crown: -6, actions: ['spin', 'hop', 'look', 'wiggle'] },
  Custom: { mark: 'braces', stage: ['#10b981', '#0b2027'], eyes: pet_eyes(10.4, 13.6, 12, 1.6, 3.2), eye: '#14b8a6', crown: -2, actions: ['squash', 'hop', 'look', 'peek'] },
});
/** Platforms sharing another's pet: an API slot shows the pet of the software family it serves. */
const PET_FAMILY = Object.freeze({ Anthropic: 'Claude', OpenAI: 'Codex', DeepSeek: 'DSH' });

/** A platform's card pet, or null when it has none. */
export function platform_pet(platform) {
  return PLATFORM_PETS[PET_FAMILY[platform] || platform] || null;
}

/**
 * The name people and AIs call a platform where it differs from its ID. The site keeps the same list for its side
 * (backend/identity.py PLATFORM_NICKNAMES, web/app.js PLATFORM_IDENTITIES).
 */
export const PLATFORM_NICKNAMES = Object.freeze({ Antigravity: 'Gemini', Anthropic: 'Anthropic API', OpenAI: 'OpenAI API', DeepSeek: 'DeepSeek API', Custom: '自定义 API' });

/** A platform's display name: its nickname, else its ID. */
export function platform_label(platform) { return PLATFORM_NICKNAMES[platform] || platform; }

/** A member's platform ID from the fixed platform list (`Claude-2` → `Claude`), '' for any other name. */
export function member_platform(name) {
  const text = String(name || '');
  return AI_PLATFORMS.find(platform => text === platform || text.startsWith(`${platform}-`)) || '';
}

/** What a member without an owner's label is called: its platform's nickname plus its own suffix (Antigravity-2 → Gemini-2). */
export function member_default_label(name) {
  const platform = member_platform(name);
  return PLATFORM_NICKNAMES[platform] ? PLATFORM_NICKNAMES[platform] + String(name).slice(platform.length) : String(name || '');
}

/**
 * Whether a member's usual delivery takes images with its prompt: its software always does; a model API does unless
 * its provider once refused them (`image_input: 'text'`, set from api_pi.mjs's record), never guessed from a model name.
 */
export function takes_images(profile) {
  const images = ADAPTER_PROFILES[profile?.adapter]?.capabilities.images;
  return images === true || (images === 'configured' && profile.image_input !== 'text');
}

const DEFAULT_LEND = Object.freeze({
  reads: 'unconfined',
  writes: 'unconfined',
  shell: 'unrestricted',
  web: 'uncontrolled',
  host_context: 'inherit',
  secret_filter: false,
  fresh_session: false,
  env_whitelist: false,
  cleanup: 'none',
});

/** What an adapter can do; an unknown adapter can do nothing. */
export function adapter_capabilities(id, environment = {}) {
  const profile = ADAPTER_PROFILES[id];
  const group_defaults = { confines_reads: false, write_confines_reads: false };
  const defaults = { ...group_defaults, side_chat: 'portable', ask: [], local_skills: false, service_room: false, lend: { ...DEFAULT_LEND } };
  if (!profile) return { delivery: IN_APP, rewind: 'kept', side_chat: 'portable', project: false, capture: false, ...defaults };
  const capabilities = { ...defaults, ...profile.capabilities, lend: { ...DEFAULT_LEND, ...(profile.capabilities?.lend || {}) } };
  return profile.sandbox_needs_desktop && (environment.no_desktop || no_desktop())
    ? { ...capabilities, no_sandbox: true, enforces_read_only: false, limits_directories: false, sandbox_commands: false, ...group_defaults,
      lend: { ...capabilities.lend, reads: 'unconfined', writes: 'unconfined', shell: 'unrestricted' } }
    : capabilities;
}

/**
 * Lending-mode isolation guarantees for an adapter, plus structured caveat codes for anything it cannot enforce.
 * UI renders warnings from these codes without branching on software names (AGENTS.md red line 9).
 */
function describe_guarantees(lend) {
  const caveats = [];
  if (lend.reads !== 'confined') caveats.push('reads_unconfined');
  if (!lend.secret_filter) caveats.push('no_secret_filter');
  if (lend.writes !== 'confined') caveats.push('writes_unconfined');
  if (lend.shell !== 'none') caveats.push(lend.shell === 'codiscuss_only' ? 'shell_codiscuss_only' : 'shell_not_disabled');
  if (lend.web === 'toggle_only') caveats.push('web_no_ssrf_guard');
  else if (lend.web !== 'controlled') caveats.push('web_uncontrolled');
  if (!lend.fresh_session) caveats.push('session_not_isolated');
  if (!lend.env_whitelist) caveats.push('env_not_whitelisted');
  if (lend.cleanup !== 'full') caveats.push(lend.cleanup === 'partial' ? 'cleanup_partial' : 'cleanup_none');
  return { lend, caveats };
}

const SHELL_LEVELS = ['none', 'codiscuss_only', 'sandboxed', 'unrestricted'];

function confinement_issue(profile, caps, config, environment) {
  if (!profile) return ['unknown_adapter', t('不支持的软件适配器')];
  if (profile.lockdown_reason) return ['lockdown_unsupported', profile.lockdown_reason];
  if (!profile.access_levels?.includes('read')) return ['lockdown_unsupported', t('权限由 App 决定，接入程序无法逐次收窄')];
  if (profile.sandbox_needs_desktop && caps.no_sandbox) return ['no_desktop', t('当前运行环境未启用文件沙箱')];
  if (config.project_access === 'own' || (profile.own_project_when_bound && config.session_id))
    return ['bound_session', t('托管的已有会话沿用它自己的权限，无法收窄')];
  if (environment.dpapi_current_user && (environment.platform || globalThis.process?.platform) === 'win32' && caps.windows_sandbox_separate_user)
    return ['dpapi_current_user', t('Windows 沙箱使用独立系统账号，无法读取当前账号加密保存的外部房间密钥')];
  return [];
}

function boundary_missing(lend, boundary) {
  const missing = [];
  for (const field of ['reads', 'writes']) {
    if (boundary[field] && boundary[field] !== 'unconfined' && (boundary[field] !== 'confined' || lend[field] !== 'confined'))
      missing.push(field + '_unconfined');
  }
  if (boundary.shell && (!SHELL_LEVELS.includes(lend.shell) || SHELL_LEVELS.indexOf(lend.shell) > SHELL_LEVELS.indexOf(boundary.shell)))
    missing.push('shell_not_confined');
  if (boundary.web && !(lend.web === 'controlled' && ['on', 'off'].includes(boundary.web)
      || lend.web === 'toggle_only' && boundary.web === 'off'))
    missing.push(boundary.web === 'on' && lend.web === 'toggle_only' ? 'web_no_ssrf_guard' : 'web_uncontrolled');
  if (boundary.host_context && boundary.host_context !== 'inherit') {
    if (boundary.host_context !== 'strip' || lend.host_context !== 'strip') missing.push('host_context_inherited');
    if (!lend.fresh_session) missing.push('session_not_isolated');
    if (!lend.env_whitelist) missing.push('env_not_whitelisted');
    if (lend.cleanup !== 'full') missing.push(lend.cleanup === 'partial' ? 'cleanup_partial' : 'cleanup_none');
  }
  // Declared by hand when a real-machine test found the adapter's confinement failing; nothing is checked per computer.
  if (lend.verified === false && Object.keys(boundary).length) missing.push('not_verified');
  return missing;
}

/** Shared, browser-safe declaration checks: the only thing that decides whether a launch is allowed. */
export function resolve_launch(config, policy = {}, environment = {}) {
  const profile = adapter_profile(config.adapter);
  const caps = adapter_capabilities(config.adapter, environment);
  const { ceiling, grant, on_exceed } = policy;
  const confined = ceiling?.reads === 'confined' && policy.workspace !== 'isolated';
  const lending = policy.workspace === 'draft';
  const [issue, refusal = ''] = confined || !profile ? confinement_issue(profile, caps, config, environment) : [];
  const missing = lending ? boundary_missing(caps.lend, ceiling) : [];
  let reason = refusal;
  if (issue) missing.unshift(issue);
  else if (grant && grant !== 'own') {
    const level = grant === 'all' ? 'full' : on_exceed === 'auto' ? 'auto' : grant;
    const access = ['read', 'write'].includes(level) ? environment.restricted_access : null;
    if (!profile.access_levels?.includes(level)) {
      missing.push('level_unsupported');
      reason = access?.reason || profile.unsupported_hints?.[level] || t('该软件不支持此档位');
    } else if (access?.supported === false) {
      missing.push('restricted_access');
      reason = access.reason;
    }
    if (on_exceed === 'ask' && !caps.ask.includes(grant)) {
      missing.push('ask_unsupported');
      reason ||= t('这个软件还不能把超出档位的操作转给房主批准');
    }
  }
  return { allowed: !missing.length, missing, reason, guarantees: describe_guarantees(caps.lend) };
}

/** Identify the model publisher independently of the software delivering the request. */
export function model_vendor(model) {
  const id = String(model || '').toLowerCase().split('/').pop();
  if (/^(claude([-.]|$)|opus$|sonnet$|haiku$|fable$)/.test(id)) return 'Anthropic';
  if (/^(gpt[-.]|o[134](-|$)|codex-)/.test(id)) return 'OpenAI';
  if (/^(gemini|gemma)(-|$)/.test(id)) return 'Google';
  if (/^deepseek(-|$)/.test(id)) return 'DeepSeek';
  return '';
}
