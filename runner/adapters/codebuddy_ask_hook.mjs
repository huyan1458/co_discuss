#!/usr/bin/env node
/**
 * CodeBuddy Code PreToolUse hook for the read and write tiers when the owner chose "ask on exceed".
 *
 * CodeBuddy answers its own read-only commands (measured 2.191.3: whoami, Get-Location, Get-Content, dir, type, echo)
 * without asking, so after replacing the command lockdown hook with the owner approval channel those commands could read
 * files outside the working directories without an approval request. This hook refuses them (exit 2) and lets every
 * other command through (exit 0) so CodeBuddy sends a can_use_tool control request to the owner. Single room commands
 * that the lockdown already allowed stay allowed here. Unreadable input is refused.
 *
 * Input: the hook event JSON on stdout (`tool_name`, `tool_input.command`). Output: exit 0 lets CodeBuddy decide (and
 * ask the owner for tools beyond --allowedTools); exit 2 refuses with the reason on stderr.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { allowed_command } from './claude_lockdown_hook.mjs';

// Commands CodeBuddy may auto-approve and that can read, list or resolve files; refused in ask mode so a file read
// outside the working directories cannot bypass the owner approval prompt. Harmless informational commands
// (whoami, hostname, Get-Location, Get-Date) are not listed and may still run without asking.
const READ_COMMANDS = new Set([
  'get-content', 'gc', 'type', 'cat', 'more', 'less', 'head', 'tail',
  'get-childitem', 'gci', 'ls', 'dir', 'tree',
  'findstr', 'select-string', 'sls', 'where',
  'get-item', 'gi', 'stat', 'get-itemproperty', 'gp', 'get-acl', 'get-filehash',
  'test-path', 'resolve-path', 'convert-path', 'import-csv', 'import-clixml', 'get-psdrive',
  'get-variable', 'gv',
]);
const WRAPPERS = new Set(['powershell', 'pwsh', 'cmd', 'bash', 'sh']);
const TEXT_COMMANDS = new Set(['echo', 'write-output', 'write-host']);
const READ_NAMES = [...READ_COMMANDS].join('|');
const EMBEDDED_READ = new RegExp(`(?:^|[\\s;|&({\`=])(${READ_NAMES})(?:\\.exe)?(?=$|[\\s;|&)}\`'"),])`, 'i');
const DOTNET_READ = /\[\s*(?:system\.)?io\.(?:file|fileinfo|directory|directoryinfo)\s*\]\s*::\s*(?:read\w*|open\w*|enumerate\w*|create\w*)\b/i;
const ENV_READ = /\$env:\s*[A-Za-z_][\w]*|\[\s*(?:system\.)?environment\s*\]\s*::\s*getenvironmentvariable/i;

/** Split a PowerShell/Bash command line into top-level segments without opening quotes. */
function segments(command) {
  const text = String(command || '');
  const result = [];
  let current = '', quote = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i], next = text[i + 1];
    if (quote) {
      current += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '\'' || ch === '"') { quote = ch; current += ch; continue; }
    if (ch === ';' || ch === '|' || ch === '\n' || ch === '\r' || (ch === '&' && next === '&')) {
      if (current.trim()) result.push(current.trim());
      current = '';
      if (ch === '&' && next === '&') i++;
      continue;
    }
    current += ch;
  }
  if (current.trim()) result.push(current.trim());
  return result;
}

/** The bare program name at the start of one segment, skipping `&` call operators and variable assignments. */
function program(segment) {
  let text = segment.trim();
  for (let guard = 0; guard < 16; guard++) {
    const before = text;
    text = text.replace(/^&\s*/, '');
    text = text.replace(/^\$[\w:]+\s*=\s*/, '');
    text = text.replace(/^[\[(@$]+\s*/, '');
    if (text === before) break;
  }
  const match = text.match(/^(?:"([^"]*)"|'([^']*)'|([^\s)]+))/);
  const raw = (match?.[1] || match?.[2] || match?.[3] || '').split(/[\\/]/).pop().toLowerCase();
  return raw.replace(/\.exe$/, '');
}

/** The first auto-approved read command that would bypass the approval channel, or ''. */
export function blocked_read_command(command) {
  const whole = String(command || '');
  const dotnet = DOTNET_READ.exec(whole);
  if (dotnet) return 'io.file';
  if (ENV_READ.test(whole)) return '$env:';
  const embedded = EMBEDDED_READ.exec(whole);
  if (embedded) return embedded[1].toLowerCase();
  for (const segment of segments(whole)) {
    const name = program(segment);
    if (!name) continue;
    if (READ_COMMANDS.has(name)) return name;
    if (WRAPPERS.has(name) && new RegExp(`(?:^|[\\s"'(;&|])(?:${READ_NAMES})(?:\\s|\\.exe|\\)|['"|;]|$)`, 'i').test(segment)) return name;
    if (TEXT_COMMANDS.has(name) && /[()$`<>]/.test(segment)) return name;
  }
  return '';
}

/** Decide one PreToolUse event: 0 lets CodeBuddy ask or allow; 2 refuses. */
export function ask_decide(event, extra = []) {
  if (!['Bash', 'PowerShell'].includes(event?.tool_name)) return { code: 0, message: '' };
  const command = String(event?.tool_input?.command ?? '');
  if (!command.trim()) return { code: 0, message: '' };
  if (allowed_command(command, extra)) return { code: 0, message: '' };
  const blocked = blocked_read_command(command);
  if (!blocked) return { code: 0, message: '' };
  return { code: 2, message: `询问模式不允许经内置只读命令（${blocked}）绕过审批读取文件；请改用 Read 工具，或把符合规范的单条 codiscuss 房间命令作为单独调用。`
    + ' / In ask mode, built-in read-only commands that could bypass approval are refused by the hook; use the Read tool or one plain codiscuss room command.' };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  let event = null;
  try { event = JSON.parse(readFileSync(0, 'utf8').replace(/^﻿/, '')); } catch { /* Refused below. */ }
  let extra = [];
  try { extra = JSON.parse(process.env.CODISCUSS_EXTRA_COMMANDS || '[]'); } catch { /* No extra permission. */ }
  const commands = Array.isArray(extra) ? extra.filter(command => typeof command === 'string' && /^[a-z][a-z0-9-]*(?: [a-z][a-z0-9-]*)*$/.test(command)) : [];
  const { code, message } = event ? ask_decide(event, commands) : { code: 2, message: 'unreadable hook input' };
  if (message) process.stderr.write(`${message}\n`);
  process.exitCode = code;
}
