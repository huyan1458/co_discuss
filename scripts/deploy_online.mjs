// One-command online deploy: relay Worker -> entry Worker -> Pages.
// Usage (from the checkout root): node scripts/deploy_online.mjs --config .wrangler/deploy/wrangler.jsonc
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const MAX_ATTEMPTS = 5;
const ENTRY_URL_PATTERN = /https:\/\/[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.workers\.dev/g;

/** Return the last workers.dev URL printed by wrangler, or null. */
export function parse_entry_url(output) {
  const found = String(output).match(ENTRY_URL_PATTERN);
  return found ? found[found.length - 1] : null;
}

/** True when the Pages config text binds the RELAY Durable Object. */
export function has_relay_binding(config_text) {
  return config_text.includes('"RELAY"');
}

/** Read vars.ENTRY_URL from JSONC text without parsing it (null when absent). */
export function read_entry_url(config_text) {
  const match = config_text.match(/"ENTRY_URL"\s*:\s*"([^"]*)"/);
  return match ? match[1] : null;
}

/** Return config text with vars.ENTRY_URL set to url; the rest of the file is kept as is. */
export function set_entry_url(config_text, url) {
  if (read_entry_url(config_text) !== null) {
    return config_text.replace(/("ENTRY_URL"\s*:\s*")[^"]*(")/, (_, head, tail) => `${head}${url}${tail}`);
  }
  const vars_open = config_text.match(/"vars"\s*:\s*\{/);
  if (vars_open) {
    const at = vars_open.index + vars_open[0].length;
    const rest = config_text.slice(at);
    const empty = /^\s*\}/.test(rest);
    return `${config_text.slice(0, at)}\n    "ENTRY_URL": "${url}"${empty ? '\n  ' : ','}${rest}`;
  }
  const last_brace = config_text.lastIndexOf('}');
  if (last_brace < 0) throw new Error('Config is not a JSON object');
  const head = config_text.slice(0, last_brace).replace(/\s+$/, '');
  const comma = /[{,]$/.test(head) ? '' : ',';
  return `${head}${comma}\n  "vars": { "ENTRY_URL": "${url}" }\n${config_text.slice(last_brace)}`;
}

/** Run a command; returns { ok, output }. Windows needs a shell to resolve npx. */
function run_once(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', shell: process.platform === 'win32' });
  const output = `${result.stdout || ''}${result.stderr || ''}`;
  return { ok: result.status === 0, output };
}

/** Run a command with up to MAX_ATTEMPTS tries; prints the last lines and returns the full output. */
function run_with_retry(command, args) {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const { ok, output } = run_once(command, args);
    console.log(output.trim().split('\n').slice(-3).join('\n'));
    if (ok) return output;
    console.log(`== 第 ${attempt} 次失败${attempt < MAX_ATTEMPTS ? '，重试' : ''}`);
  }
  throw new Error(`命令失败（已重试 ${MAX_ATTEMPTS} 次）：${command} ${args.join(' ')}`);
}

function parse_config_arg(argv) {
  const at = argv.indexOf('--config');
  if (at < 0 || !argv[at + 1]) throw new Error('用法：node scripts/deploy_online.mjs --config .wrangler/deploy/wrangler.jsonc');
  return resolve(argv[at + 1]);
}

function deploy_relay_and_entry(config_path) {
  console.log('[1/3] 部署中转 Worker');
  run_with_retry('npx', ['wrangler', 'deploy', '--config', 'deploy/updates.wrangler.jsonc']);
  console.log('[2/3] 部署入口 Worker');
  const generated = run_once('node', ['scripts/entry_config.mjs']);
  if (!generated.ok) throw new Error(`entry_config 失败：\n${generated.output}`);
  const output = run_with_retry('npx', ['wrangler', 'deploy', '--config', '.wrangler/entry.json']);
  const url = parse_entry_url(output);
  if (!url) throw new Error('未能从 wrangler 输出里解析入口 Worker 地址');
  const text = readFileSync(config_path, 'utf8');
  if (read_entry_url(text) !== url) {
    writeFileSync(config_path, set_entry_url(text, url));
    console.log(`已把 ENTRY_URL 写入 ${config_path}`);
  }
  return url;
}

function main() {
  const config_path = parse_config_arg(process.argv.slice(2));
  const has_relay = has_relay_binding(readFileSync(config_path, 'utf8'));
  const entry_url = has_relay ? deploy_relay_and_entry(config_path) : null;
  if (!has_relay) console.log('配置里没有 RELAY 绑定，跳过中转与入口 Worker');
  console.log('[3/3] 部署网站（Pages）');
  run_with_retry('npx', ['wrangler', 'pages', 'deploy', '--branch', 'main', '--commit-dirty=true', '--cwd', dirname(config_path)]);
  if (entry_url) console.log(`入口 Worker 地址：${entry_url}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
