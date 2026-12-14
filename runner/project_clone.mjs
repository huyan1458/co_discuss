import { spawn, spawnSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { get as https_get } from 'node:https';
import { BlockList, connect, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

import { account_project_name, PROJECT_CLONE_PREFIX } from './account_space.mjs';
import { t } from './i18n.mjs';
import { plain_absolute } from './remote_policy.mjs';

// The hosted entry relay waits 30 seconds for response headers. Leave time to stop Git and clean up.
const CLONE_TIMEOUT_MS = 22_000;
const KILL_TIMEOUT_MS = 3_000;
const GITHUB_DNS_TIMEOUT_MS = 4_000;
const GITHUB_DNS_MAX_BYTES = 4_096;
const GITHUB_DNS_NAME = 'github.com.';
const GITHUB_DNS_URL = 'https://dns.google/resolve?name=github.com&type=A&edns_client_subnet=0.0.0.0%2F0';
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\s*\.|$)/i;
const NON_PUBLIC = new BlockList();
const GLOBAL_IPV6 = new BlockList();
const FAKE_IPV4 = new BlockList();
GLOBAL_IPV6.addSubnet('2000::', 3, 'ipv6');
FAKE_IPV4.addSubnet('198.18.0.0', 15, 'ipv4');
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) {
  NON_PUBLIC.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  NON_PUBLIC.addSubnet(address, prefix, 'ipv6');
}

/** Build a localized clone error without exposing the submitted URL or Git output. */
export function clone_error(template, params = {}) {
  return Object.assign(new Error(t(template, params)), { error_text: { template, params } });
}

function repository_url(value) {
  const address = typeof value === 'string' ? value.trim() : '';
  const authority = /^https:\/\/([^/]+)\//i.exec(address)?.[1];
  const url = URL.parse(address);
  if (!authority || authority.includes('@') || /[?#\\\x00-\x20\x7f]|%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(address)
      || url?.protocol !== 'https:' || url.pathname === '/') {
    throw clone_error('请输入不含凭据、查询参数或片段的 HTTPS Git 仓库地址。');
  }
  return url;
}

function is_public_address(address, family, local_addresses) {
  const family_name = family === 6 ? 'ipv6' : 'ipv4';
  return (family === 4 || GLOBAL_IPV6.check(address, family_name))
    && !NON_PUBLIC.check(address, family_name) && !local_addresses.check(address, family_name);
}

async function github_dns_answers(signal, get_dns) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(GITHUB_DNS_TIMEOUT_MS)]);
  const response = await new Promise((resolve, reject) => {
    get_dns(GITHUB_DNS_URL, { agent: false, rejectUnauthorized: true, signal: deadline }, resolve).once('error', reject);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    return [];
  }
  let body = '';
  for await (const chunk of response.setEncoding('utf8')) {
    body += chunk;
    if (Buffer.byteLength(body) > GITHUB_DNS_MAX_BYTES) return [];
  }
  const result = JSON.parse(body);
  const question = result.Question?.[0];
  if (result.Status !== 0 || result.TC !== false || question?.name !== GITHUB_DNS_NAME || question.type !== 1
      || !Array.isArray(result.Answer)) return [];
  const records = result.Answer.filter(record => record?.name === GITHUB_DNS_NAME && record.type === 1);
  if (records.some(record => isIP(record.data) !== 4)) return [];
  return records.map(record => ({ address: record.data, family: 4 }));
}

/** Resolve and validate the addresses that the Git CONNECT proxy may use. */
export async function repository_endpoint(url, { public_only, signal, lookup_host = lookup, get_dns = https_get }) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(host);
  let answers = family ? [{ address: host, family }] : await Promise.race([
    lookup_host(host, { all: true }).catch(() => []), once(signal, 'abort').then(() => []),
  ]);
  if (public_only && !signal.aborted && url.origin === 'https://github.com' && answers.length
      && answers.every(({ address, family }) => family === 4 && FAKE_IPV4.check(address, 'ipv4'))) {
    // Only the fixed GitHub A-record query leaves this computer. The repository URL stays with Git.
    answers = await github_dns_answers(signal, get_dns).catch(() => []);
  }
  if (signal.aborted) throw clone_error('克隆 Git 仓库超时，请重试。');
  if (!answers.length) throw clone_error('无法解析 Git 仓库域名。');
  if (public_only) {
    const local_addresses = new BlockList();
    for (const entry of Object.values(networkInterfaces()).flat()) {
      local_addresses.addAddress(entry.address, entry.family.toLowerCase());
    }
    if (answers.some(({ address, family }) => !is_public_address(address, family, local_addresses))) {
      throw clone_error('托管账号和配对设备只能从公网 HTTPS Git 仓库克隆。');
    }
  }
  return { answers, port: Number(url.port || 443), authority: `${url.hostname}:${url.port || 443}` };
}

// Git can open additional HTTP requests. A CONNECT proxy pins every connection to the same validated origin.
async function repository_proxy({ answers, port, authority }) {
  const sockets = new Set();
  const server = createServer((_request, response) => response.writeHead(403).end());
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('connect', (request, client, head) => {
    if (request.url.toLowerCase() !== authority.toLowerCase()) return client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    const upstream = connect({ port, host: 'repository', lookup(_host, options, callback) {
      if (options.all) callback(null, answers);
      else callback(null, answers[0].address, answers[0].family);
    } });
    client.on('error', () => upstream.destroy());
    client.on('close', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    upstream.on('close', () => { if (!client.writableEnded) client.destroy(); });
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: `http://127.0.0.1:${server.address().port}`, close() {
    for (const socket of sockets) socket.destroy();
    server.close();
  } };
}

function git_environment(directory) {
  return { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    HOME: directory, USERPROFILE: directory, TMP: directory, TEMP: directory, TMPDIR: directory,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(directory, '.gitconfig'), GIT_CEILING_DIRECTORIES: dirname(directory),
    GIT_ALLOW_PROTOCOL: 'https', GIT_TERMINAL_PROMPT: '0' };
}

function stop_git(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    if (spawnSync(executable, ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true, stdio: 'ignore', timeout: KILL_TIMEOUT_MS }).status !== 0) child.kill('SIGKILL');
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') child.kill('SIGKILL'); }
  }
}

function run_git(args, directory, { signal, spawn_git }) {
  if (signal.aborted) throw clone_error('克隆 Git 仓库超时，请重试。');
  return new Promise((resolve, reject) => {
    const child = spawn_git('git', args, { cwd: directory, env: git_environment(directory), windowsHide: true,
      detached: process.platform !== 'win32', stdio: 'ignore' });
    const stop = () => stop_git(child);
    signal.addEventListener('abort', stop, { once: true });
    child.once('error', error => reject(error.code === 'ENOENT'
      ? clone_error('找不到 Git，请先安装 Git 并加入 PATH。') : clone_error('无法启动 Git。')));
    child.once('close', code => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted) reject(clone_error('克隆 Git 仓库超时，请重试。'));
      else resolve(code);
    });
  });
}

function verify_directory(path, expected) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) throw clone_error('文件夹不存在');
  if (stat.isSymbolicLink() || relative(path, realpathSync.native(path))
      || expected && (stat.dev !== expected.dev || stat.ino !== expected.ino)) {
    throw clone_error('项目目录已重定向，无法克隆。');
  }
  if (!stat.isDirectory()) throw clone_error('文件夹不存在');
  return stat;
}

/** Validate an existing local clone parent and retain its identity across network work. */
export function clone_parent_directory(value) {
  const separator = process.platform === 'win32' ? /[\\/]/ : '/';
  if (!plain_absolute(value) || value.split(separator).includes('..')) {
    throw clone_error('项目路径须为完整的绝对路径');
  }
  const path = resolve(value);
  try { return { path, identity: verify_directory(path) }; }
  catch (error) {
    if (error.error_text) throw error;
    throw clone_error('文件夹不存在');
  }
}

function prepare_root(root, expected) {
  if (expected) return verify_directory(root, expected);
  if (!lstatSync(root, { throwIfNoEntry: false })) {
    verify_directory(dirname(root));
    try { mkdirSync(root, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  return verify_directory(root);
}

function remove_directory(parent, directory, owned) {
  // Only remove a directory created by this call, after checking its resolved location.
  verify_directory(parent.path, parent.identity);
  verify_directory(directory, owned);
  if (relative(parent.path, dirname(directory))) throw clone_error('项目目录已重定向，无法克隆。');
  rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
}

function publish_clone(parent, checkout, path, name, publish) {
  verify_directory(parent.path, parent.identity);
  verify_directory(checkout);
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw clone_error('项目已存在：{name}', { name });
    throw error;
  }
  const owned = verify_directory(path);
  try {
    for (const entry of readdirSync(checkout)) renameSync(join(checkout, entry), join(path, entry));
    return publish({ name, path });
  } catch (error) {
    remove_directory(parent, path, owned);
    throw error;
  }
}

/** Clone and check out the remote default branch before reserving and publishing the project directory. */
export async function clone_project(root, raw_name, raw_url, { public_only, publish, root_identity, spawn_git = spawn, timeout_ms = CLONE_TIMEOUT_MS }) {
  let name;
  try { name = account_project_name(raw_name); }
  catch { throw clone_error('请输入有效的项目名称。'); }
  if (WINDOWS_DEVICE_NAME.test(name)) throw clone_error('请输入有效的项目名称。');
  const url = repository_url(raw_url);
  const signal = AbortSignal.timeout(timeout_ms);
  const endpoint = await repository_endpoint(url, { public_only, signal });
  try {
    return await perform_clone(root, name, url, { endpoint, signal, publish, root_identity, spawn_git });
  } catch (error) {
    if (error.error_text) throw error;
    throw clone_error('无法保存 Git 项目，请检查项目目录和磁盘空间。');
  }
}

async function perform_clone(root, name, url, { endpoint, signal, publish, root_identity, spawn_git }) {
  const parent = { path: root, identity: prepare_root(root, root_identity) };
  const path = join(root, name);
  if (lstatSync(path, { throwIfNoEntry: false })) throw clone_error('项目已存在：{name}', { name });
  const staging = mkdtempSync(join(root, PROJECT_CLONE_PREFIX));
  const owned_staging = verify_directory(staging);
  const checkout = join(staging, 'checkout');
  let proxy;
  try {
    proxy = await repository_proxy(endpoint);
    const args = ['-c', `http.proxy=${proxy.url}`, '-c', 'http.followRedirects=false', '-c', 'http.sslVerify=true'];
    if (process.platform === 'win32') args.push('-c', 'http.sslBackend=openssl');
    const outcome = await run_git([...args, 'clone', '--single-branch', '--no-tags', '--no-recurse-submodules',
      '--template=', '--', url.href, checkout], staging, { signal, spawn_git });
    if (outcome !== 0) throw clone_error('无法克隆 Git 仓库，请检查地址是否可直接访问且无需登录。');
    verify_directory(root, parent.identity);
    verify_directory(staging, owned_staging);
    verify_directory(checkout);
    if (await run_git(['-C', checkout, 'rev-parse', '--verify', 'HEAD'], staging, { signal, spawn_git }) !== 0) {
      throw clone_error('Git 仓库没有可检出的默认分支。');
    }
    verify_directory(staging, owned_staging);
    return publish_clone(parent, checkout, path, name, publish);
  } finally {
    proxy?.close();
    remove_directory(parent, staging, owned_staging);
  }
}
