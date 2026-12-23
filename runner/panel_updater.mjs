#!/usr/bin/env node
/**
 * Install a new codiscuss version for the management panel's update button, from outside the package folder.
 *
 * npm replaces a global package by renaming its folder, which Windows refuses (EBUSY) while any process runs from it,
 * the panel included. So the panel stops what runs from the package, copies this file into the service directory, starts
 * it from there and exits. This waits for the panel to exit, installs, records the result in the update record and starts
 * the installed panel, which finishes the remaining steps. Its language module is loaded before installation; afterward
 * it uses only Node built-ins because the package folder is replaced while this runs.
 *
 * Usage: node panel_updater.mjs --data DIR --pid PANEL_PID --panel ADMIN_PANEL_SCRIPT --port PORT
 */
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

// Shared with admin_panel.mjs (this file cannot import it).
const JOB_FILE = 'panel-update.json';
const LOG_FILE = join('update', 'update.log');
const NPM_PACKAGE = 'codiscuss';
const EXIT_WAIT_MS = 30_000;
const POLL_MS = 300;
// Windows may keep a folder busy a moment after its last process exits (an antivirus scan, for one).
const INSTALL_ATTEMPTS = 3;
const RETRY_MS = 3000;
const OUTPUT_LIMIT = 4000;

const sleep = ms => new Promise(done => setTimeout(done, ms));

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Run npm to its end; fails with the last lines of its output. */
function npm(args, cwd, t) {
  return new Promise((done, fail) => {
    // npm is a .cmd on Windows, which only a shell runs.
    const child = spawn('npm', args, { cwd, shell: process.platform === 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output = (output + chunk).slice(-OUTPUT_LIMIT); });
    child.stderr.on('data', chunk => { output = (output + chunk).slice(-OUTPUT_LIMIT); });
    child.on('error', fail);
    child.on('exit', code => code === 0 ? done() : fail(new Error(t('npm {args} 失败（退出码 {code}）：{output}', { args: args.join(' '), code, output: output.trim().split(/\r?\n/).slice(-3).join(' ') }))));
  });
}

function append_log(data, message) {
  try {
    const path = join(data, LOG_FILE);
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${new Date().toISOString()} ${message}\n`, { mode: 0o600 });
  } catch { /* Never block an update on logging. */ }
}

async function main() {
  const { values } = parseArgs({ options: { data: { type: 'string' }, pid: { type: 'string' }, panel: { type: 'string' }, port: { type: 'string' } } });
  // Load both language modules into memory before npm replaces their package folder.
  const { t } = await import(new URL('./i18n.mjs', pathToFileURL(values.panel)).href);
  const job_path = join(values.data, JOB_FILE);
  const job = JSON.parse(readFileSync(job_path, 'utf8'));
  const save = change => writeFileSync(job_path, JSON.stringify(Object.assign(job, change)), { mode: 0o600 });
  const from = job.from?.name || NPM_PACKAGE;
  const tag = `[${from}@${job.from?.version || '?'} -> ${NPM_PACKAGE}@${job.version}]`;
  const log = message => append_log(values.data, `${tag} ${message}`);
  let waited = 0;
  for (; waited < EXIT_WAIT_MS && alive(Number(values.pid)); waited += POLL_MS) await sleep(POLL_MS);
  log(`updater waited ${waited}ms for panel pid=${values.pid} (still_alive=${alive(Number(values.pid))})`);
  const target = `${NPM_PACKAGE}@${job.version}`;
  // --prefer-online: the version was just read from the registry, while npm's cached package list may predate it
  // (a fresh release fails with "notarget" until the cache expires).
  const install = () => npm(['install', '--global', '--prefer-online', target], values.data, t);
  let failure = null, migrated = false, panel = values.panel;
  if (from === NPM_PACKAGE) failure = await attempts(install, log, 'npm install');
  else {
    // The rename: both packages own the `codiscuss` command, so npm refuses the new one (EEXIST) while the old one is
    // installed. Download first, so the time without a command is only the local install; put the old version back if
    // that fails. ~/.codiscuss is outside both package folders and stays untouched.
    failure = await attempts(() => npm(['cache', 'add', target], values.data, t), log, 'npm cache add');
    if (!failure) {
      failure = await attempts(() => npm(['uninstall', '--global', from], values.data, t), log, 'npm uninstall')
        || await attempts(install, log, 'npm install');
      if (failure) {
        const restored = await attempts(() => npm(['install', '--global', `${from}@${job.from.version}`], values.data, t), log, 'npm restore');
        if (restored) failure = new Error(t('{reason}；装回 {name} v{version} 也失败：{restore}，请在终端运行 npm install --global {target}',
          { reason: failure.message, name: from, version: job.from.version, restore: restored.message, target }));
      } else {
        migrated = true;
        // The panel the old one named sits in node_modules/<old name>/runner; the new one sits beside it.
        const modules = dirname(dirname(dirname(values.panel)));
        if (basename(modules) === 'node_modules') panel = join(modules, NPM_PACKAGE, 'runner', 'admin_panel.mjs');
      }
    }
  }
  if (failure) log(`install_failed: ${failure.message}`);
  else log(`installed v${job.version} (migrated=${migrated})`);
  save(failure ? { status: 'install_failed', steps: [...job.steps, { text: t('安装失败：{reason}', { reason: failure.message }), failed: true }] }
    : { status: 'installed', migrated, steps: [...job.steps, { text: t('已安装 v{version}', { version: job.version }), failed: false }] });
  // The installed panel (the old one when npm failed) takes over the open window's key and sessions from the environment.
  log(`starting panel: ${panel}`);
  spawn(process.execPath, [panel, 'start', '--data', values.data, '--port', values.port],
    { cwd: values.data, detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

/** Run an npm step up to INSTALL_ATTEMPTS times; returns the last failure, or null once it worked. */
async function attempts(step, log, label) {
  let failure = null;
  for (let attempt = 1; attempt <= INSTALL_ATTEMPTS; attempt += 1) {
    try { log(`${label} attempt ${attempt}/${INSTALL_ATTEMPTS}`); await step(); log(`${label} attempt ${attempt} ok`); return null; }
    catch (error) { failure = error; log(`${label} attempt ${attempt} failed: ${error.message}`); if (attempt < INSTALL_ATTEMPTS) await sleep(RETRY_MS); }
  }
  return failure;
}

main().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
