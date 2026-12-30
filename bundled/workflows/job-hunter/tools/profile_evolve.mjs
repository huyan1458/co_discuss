#!/usr/bin/env node
/**
 * profile_evolve.mjs — 候选人画像自学习演化引擎 v4（纯 Node.js 22.5+ 零依赖）
 *
 * v4 核心防线：
 *   1. 待确认提议单、备份与互斥锁统一移至 ~/.codiscuss/job-hunter/profile-evolve/<hash>/（绝不污染 HOME 根目录与项目 Git 仓库）
 *   2. 备份最多保留 20 份（淘汰最老）；自动清理超过 7 天的陈旧孤儿待审单
 *   3. --line N 严格校验落在目标 --target 二级标题节区间 [start+1, end) 内（防跨节越界误删）
 *   4. --target strategy 强制反小样本过拟合硬闸门：
 *        - --evidence-type user_explicit：用户本人当场拍板直接放行
 *        - --evidence-type data_verified：硬校验 sample_size >= 15 && window_days >= 2，否则退出码 1 要求改记 memory
 *   5. 互斥文件锁（wx 排他创建 + 超时陈旧锁回收）+ 智能锚点重定位（--allow-rebase 时同批连续 apply 不假冲突）
 *   6. parseLedgerSummary 兼容阿拉伯数字与中文序号及子标题（## 二、 / ## 三、 / ### B.）
 *   7. funnel 行按未转义 | 严格校验 11 列
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const DEFAULT_MEMORY_TTL_DAYS = 14;
const MAX_BACKUPS = 20;
const STALE_PROPOSAL_DAYS = 7;
const LOCK_STALE_MS = 30_000;
const MIN_STRATEGY_SAMPLE_SIZE = 15;
const MIN_STRATEGY_WINDOW_DAYS = 2;
const FUNNEL_EXPECTED_COLS = 11;

const VALID_TARGETS = new Set(["strategy", "memory", "constraint", "funnel"]);
const VALID_OPS = new Set(["add", "replace", "remove"]);
const VALID_EVIDENCE_TYPES = new Set(["user_explicit", "data_verified"]);

const SECTION_HEADINGS = {
  constraint: "## 3. 对外沟通红线与必写限定词",
  strategy: "## 4. 长期应聘战术（经用户确认生效）",
  memory: "## 5. 近期市场行情记录（带到期日自动过期）",
  funnel: "## 6. 投递—已读—回复—约面转化漏斗与演化日志",
};

const SECTION_PATTERNS = {
  constraint: /^##\s+(?:3\.|三[、.])?\s*.*(?:沟通红线|必写限定词)/,
  strategy: /^##\s+(?:4\.|四[、.])?\s*.*(?:长期应聘战术|应聘战术|长期应聘策略|Strategy)/i,
  memory: /^##\s+(?:5\.|五[、.])?\s*.*(?:近期市场行情|市场行情记录|近期市场观察|实验记忆|Memory)/i,
  funnel: /^##\s+(?:6\.|六[、.])?\s*.*(?:转化漏斗|漏斗)/,
};

const EXPIRY_RE = /〔至\s*(\d{4}-\d{2}-\d{2})\s*〕/;

export function computeRevision(content) {
  return crypto.createHash("sha256").update(String(content ?? ""), "utf8").digest("hex").slice(0, 12);
}

function getProfileHash(profilePath) {
  const norm = path.resolve(profilePath).replace(/\\/g, "/");
  const key = process.platform === "win32" ? norm.toLowerCase() : norm;
  return crypto.createHash("sha256").update(key, "utf8").digest("hex").slice(0, 16);
}

export function resolveEvolveDirs(profilePath, stateDirOverride = "") {
  const baseStateDir = stateDirOverride
    ? path.resolve(stateDirOverride)
    : path.join(os.homedir(), ".codiscuss", "job-hunter");
  const root = path.join(baseStateDir, "profile-evolve", getProfileHash(profilePath));
  return {
    root,
    pendingDir: path.join(root, "pending"),
    backupDir: path.join(root, "backups"),
    lockFile: path.join(root, "evolve.lock"),
  };
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function atomicWrite(filePath, content) {
  const abs = path.resolve(filePath);
  const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, abs);
}

function formatDate(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function addDays(dateStr, days) {
  const base = dateStr ? new Date(`${dateStr}T00:00:00Z`) : new Date();
  if (Number.isNaN(base.getTime())) {
    throw new Error(`无效日期格式: "${dateStr}"，须为 YYYY-MM-DD`);
  }
  base.setUTCDate(base.getUTCDate() + days);
  return formatDate(base);
}

function todayStr(override) {
  if (override) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(override)) {
      throw new Error(`无效 --today 日期格式: "${override}"，须为 YYYY-MM-DD`);
    }
    return override;
  }
  return formatDate(new Date());
}

function findSectionRange(lines, target) {
  const re = SECTION_PATTERNS[target];
  if (!re) return null;
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (re.test(trimmed)) {
      start = i;
      break;
    }
  }
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i].trim())) {
      end = i;
      break;
    }
  }
  return { start, end };
}

function findLogHeadingLine(lines, sectionRange) {
  for (let i = sectionRange.start + 1; i < sectionRange.end; i += 1) {
    if (/^###\s+演化日志/.test(lines[i].trim())) {
      return i;
    }
  }
  return -1;
}

function countUnescapedPipes(line) {
  let count = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === "|" && line[i - 1] !== "\\") count += 1;
  }
  return count;
}

function withFileLock(lockFile, fn) {
  ensureDir(path.dirname(lockFile));
  let acquired = false;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const fd = fs.openSync(lockFile, "wx");
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), "utf8");
      fs.closeSync(fd);
      acquired = true;
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      try {
        const stat = fs.statSync(lockFile);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockFile);
          continue;
        }
      } catch {
        continue;
      }
      // 短暂自旋等待
      const end = Date.now() + 50;
      while (Date.now() < end) { /* spin */ }
    }
  }
  if (!acquired) {
    const err = new Error(`获取画像演化互斥锁超时: ${lockFile}`);
    err.exitCode = 2;
    throw err;
  }
  try {
    return fn();
  } finally {
    try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
  }
}

function cleanupStaleProposals(pendingDir, nowMs = Date.now()) {
  if (!fs.existsSync(pendingDir)) return;
  const maxAgeMs = STALE_PROPOSAL_DAYS * 24 * 3600 * 1000;
  for (const name of fs.readdirSync(pendingDir)) {
    if (!name.endsWith(".json")) continue;
    const full = path.join(pendingDir, name);
    try {
      const stat = fs.statSync(full);
      if (nowMs - stat.mtimeMs > maxAgeMs) fs.unlinkSync(full);
    } catch { /* ignore */ }
  }
}

function pruneOldBackups(backupDir) {
  if (!fs.existsSync(backupDir)) return;
  const entries = fs.readdirSync(backupDir)
    .filter((n) => n.endsWith(".bak"))
    .map((n) => {
      const full = path.join(backupDir, n);
      return { full, mtime: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
  for (let i = MAX_BACKUPS; i < entries.length; i += 1) {
    try { fs.unlinkSync(entries[i].full); } catch { /* ignore */ }
  }
}

function listPendingProposals(pendingDir) {
  cleanupStaleProposals(pendingDir);
  if (!fs.existsSync(pendingDir)) return [];
  const items = [];
  for (const name of fs.readdirSync(pendingDir).sort()) {
    if (!name.endsWith(".json")) continue;
    try {
      const p = JSON.parse(fs.readFileSync(path.join(pendingDir, name), "utf8"));
      items.push({
        proposal_id: p.proposal_id,
        target: p.target,
        op: p.op,
        reason: p.reason,
        base_revision: p.base_revision,
        created_at: p.created_at,
        content: p.content,
      });
    } catch { /* ignore corrupted */ }
  }
  return items;
}

const BANNED_STATUS_TERMINAL = new Set([
  "已证伪",
  "已停用",
  "停用",
  "永久停用",
  "暂停使用",
  "禁用",
  "已弃用",
  "弃用",
]);

function isBannedStatusCell(cellText) {
  const raw = String(cellText ?? "").replace(/\*\*|`|~~/g, "").trim();
  if (!raw) return false;
  if (/(?:待|未|暂不|观察|拟|启用|恢复|保留|\?|？)/.test(raw)) return false;
  const base = raw.replace(/[（(][^）)]*[）)]/g, "").trim();
  return BANNED_STATUS_TERMINAL.has(base);
}

function splitClausesOutsideQuotes(text) {
  const clauses = [];
  let cur = "";
  let quoteDepth = 0;
  let parenDepth = 0;
  for (const ch of text) {
    if (ch === "（" || ch === "(") parenDepth += 1;
    else if ((ch === "）" || ch === ")") && parenDepth > 0) parenDepth -= 1;
    else if (ch === "「" || ch === "『") quoteDepth += 1;
    else if ((ch === "」" || ch === "』") && quoteDepth > 0) quoteDepth -= 1;
    if (parenDepth === 0 && quoteDepth === 0 && /[，,；;。!！]/.test(ch)) {
      if (cur.trim()) clauses.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) clauses.push(cur.trim());
  return clauses;
}

function extractQueryTermsFromCell(cellText) {
  const withoutOtherParams = String(cellText ?? "").replace(
    /(?:salary|job_type|city|exp|experience|degree|scale|stage|welfare|active|page|count)\s*=\s*["'“”][^"'“”]*["'“”]/gi,
    " ",
  );
  const terms = [];
  const quoted = withoutOtherParams.match(/["'“”「『]([^"'“”「『」』]{1,40})["'“”」』]/g) || [];
  for (const q of quoted) {
    const inner = q.slice(1, -1).trim();
    if (inner && inner !== "query") terms.push(inner);
  }
  if (terms.length > 0) return terms;
  const plain = withoutOtherParams.replace(/[`'「『"”]/g, "").trim();
  return plain ? [plain] : [];
}

/**
 * 兼容阿拉伯数字（## 2. / ## 3.）与中文序号及子标题（## 二、 / ## 三、 / ### B.）
 * 搜索词效度表仅读取明确的状态列与关键词列，杜绝从备注列误提取停用词。
 */
export function parseLedgerSummary(ledgerText) {
  if (!ledgerText) return null;
  const lines = ledgerText.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/);
  let searchRows = 0;
  let jobRows = 0;
  let blacklistRows = 0;
  const bannedTerms = [];
  let section = "";
  let statusColIdx = -1;
  let queryColIdx = -1;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^(?:##\s+(?:1\.|一[、.])(?!.*(?:防风控|方法论))|#{2,3}\s+.*(?:检索词效度|搜索词效度|搜索词表))/.test(line)) {
      section = "search"; statusColIdx = -1; queryColIdx = -1; continue;
    }
    if (/^(?:##\s+(?:2\.|二[、.])(?!.*(?:检索词效度|搜索词效度|搜索词表))|#{2,3}\s+.*(?:已核验岗位|重点关注岗位|高匹配可投靶单))/.test(line)) {
      section = "jobs"; continue;
    }
    if (/^(?:###?\s+(?:3\.|三[、.]|B[.)、])(?!.*(?:已核验岗位|情报库))|#{2,3}\s+.*(?:已排雷|排雷清单|谨慎名单))/.test(line)) {
      section = "blacklist"; continue;
    }
    if (/^##\s+/.test(line)) {
      section = ""; continue;
    }
    if (!line.startsWith("|") || line.includes("---")) continue;
    const rawCols = line.split("|").map((c) => c.trim());
    const cols = rawCols.slice(1, line.endsWith("|") ? -1 : rawCols.length);
    if (section === "search" && /^\|\s*(关键词|等级|排雷日期|入库日期|日期|对象|词|状态|参数\s*\/\s*操作)\s*\|/.test(line)) {
      statusColIdx = cols.findIndex((c) => /(?:等级|状态|结论)/.test(c));
      queryColIdx = cols.findIndex((c) => /(?:关键词|搜索词|检索词|词)/.test(c));
      continue;
    }
    if (/^\|\s*(关键词|等级|排雷日期|入库日期|日期|对象|词|参数\s*\/\s*操作)\s*\|/.test(line)) continue;
    if (section === "search") {
      searchRows += 1;
      const effStatusIdx = statusColIdx !== -1 ? statusColIdx : (cols.length >= 2 ? 1 : -1);
      const effQueryIdx = queryColIdx !== -1 ? queryColIdx : 0;
      if (effStatusIdx !== -1 && effQueryIdx !== -1 && effStatusIdx < cols.length && effQueryIdx < cols.length) {
        if (isBannedStatusCell(cols[effStatusIdx])) {
          for (const term of extractQueryTermsFromCell(cols[effQueryIdx])) {
            if (!bannedTerms.includes(term)) bannedTerms.push(term);
          }
        }
      }
    } else if (section === "jobs") {
      jobRows += 1;
    } else if (section === "blacklist") {
      blacklistRows += 1;
    }
  }
  return {
    tracked_search_terms: searchRows,
    tracked_jobs: jobRows,
    blacklist_entries: blacklistRows,
    banned_search_terms: bannedTerms,
  };
}

export function extractBannedTermsFromProfileAndLedger(profileText, ledgerText = "", today = "") {
  const curDate = todayStr(today);
  const terms = new Set();
  if (profileText) {
    const lines = profileText.split(/\r?\n/);
    const mRange = findSectionRange(lines, "memory");
    if (mRange) {
      for (let i = mRange.start + 1; i < mRange.end; i += 1) {
        const t = lines[i].trim();
        if (!t.startsWith("- ") || t.startsWith("<!--")) continue;
        const expMatch = t.match(EXPIRY_RE);
        if (expMatch && expMatch[1] < curDate) continue; // 已过期不再拦截
        const body = t.slice(2).replace(EXPIRY_RE, "").trim();
        for (const clause of splitClausesOutsideQuotes(body)) {
          if (/(?:保留|启用|恢复|改试|换试)/.test(clause)) continue;
          const cleanedClause = clause.replace(/(?:暂不|尚未|未|不)(?:证伪|停用|暂避|弃用)/g, "");
          if (!/(证伪|停用|暂避|弃用)/.test(cleanedClause)) continue;
          const quoted = clause.match(/[「『"']([^「『"'，,；;]{2,30})[」』"']/g) || [];
          for (const q of quoted) {
            const inner = q.slice(1, -1).trim();
            for (const part of inner.split(/\s*[/｜|、]\s*/)) {
              const clean = part.trim();
              if (clean.length >= 2) terms.add(clean);
            }
          }
        }
      }
    }
  }
  if (ledgerText) {
    const summary = parseLedgerSummary(ledgerText);
    for (const term of summary?.banned_search_terms || []) {
      if (term) terms.add(term);
    }
  }
  return [...terms];
}

export function readProfile(profilePath, { ledgerPath = "", today = "", stateDir = "" } = {}) {
  const absProfile = path.resolve(profilePath);
  const content = fs.readFileSync(absProfile, "utf8");
  const revision = computeRevision(content);
  const lines = content.split(/\r?\n/);
  const curDate = todayStr(today);
  const dirs = resolveEvolveDirs(absProfile, stateDir);

  const strategy = [];
  const memoryActive = [];
  const memoryExpired = [];
  const constraints = [];
  const funnelRows = [];

  const sRange = findSectionRange(lines, "strategy");
  if (sRange) {
    for (let i = sRange.start + 1; i < sRange.end; i += 1) {
      const t = lines[i].trim();
      if (!t || t.startsWith("<!--")) continue;
      if (t.startsWith("- ")) strategy.push({ line: i + 1, text: t.slice(2).trim() });
    }
  }

  const mRange = findSectionRange(lines, "memory");
  if (mRange) {
    for (let i = mRange.start + 1; i < mRange.end; i += 1) {
      const t = lines[i].trim();
      if (!t || t.startsWith("<!--")) continue;
      if (!t.startsWith("- ")) continue;
      const body = t.slice(2).trim();
      const m = body.match(EXPIRY_RE);
      const expiresAt = m ? m[1] : null;
      const item = { line: i + 1, text: body, expires_at: expiresAt };
      if (expiresAt && expiresAt < curDate) memoryExpired.push(item);
      else memoryActive.push(item);
    }
  }

  const cRange = findSectionRange(lines, "constraint");
  if (cRange) {
    for (let i = cRange.start + 1; i < cRange.end; i += 1) {
      const t = lines[i].trim();
      if (!t || t.startsWith("<!--")) continue;
      // 仅统计真正包含 -> / → 的有效规则行，剔除说明行
      if (/^[-*]\s*.+?\s*(?:->|→)\s*.+?$/.test(t) && !t.includes("禁用简写")) {
        constraints.push({ line: i + 1, text: t.replace(/^[-*]\s*/, "").trim() });
      }
    }
  }

  const fRange = findSectionRange(lines, "funnel");
  if (fRange) {
    for (let i = fRange.start + 1; i < fRange.end; i += 1) {
      const t = lines[i].trim();
      if (/^###\s+演化日志/.test(t)) break;
      if (!t || t.startsWith("<!--") || !t.startsWith("|") || t.includes("---") || t.includes("批次/日期") || t.includes("赛道/话术版本")) continue;
      funnelRows.push({ line: i + 1, row: t });
    }
  }

  let ledgerSummary = null;
  if (ledgerPath && fs.existsSync(path.resolve(ledgerPath))) {
    ledgerSummary = parseLedgerSummary(fs.readFileSync(path.resolve(ledgerPath), "utf8"));
  }

  return {
    ok: true,
    profile_path: absProfile,
    revision,
    today: curDate,
    strategy,
    memory_active: memoryActive,
    memory_expired: memoryExpired,
    constraint_count: constraints.length,
    constraints,
    funnel_rows: funnelRows,
    ledger_summary: ledgerSummary,
    pending_proposals: listPendingProposals(dirs.pendingDir),
    evolve_state_dir: dirs.root,
  };
}

function normalizeProposalContent(target, op, rawContent, expiresArg, today, sampleSize = null) {
  if (op === "remove") return "";
  const text = String(rawContent ?? "").trim();
  if (!text) {
    throw new Error(`--op ${op} 时必须提供 --content`);
  }
  if (target === "constraint") {
    if (!/^.+?\s*(?:->|→)\s*.+?$/.test(text.replace(/^[-*]\s*/, ""))) {
      throw new Error('constraint 条目必须符合 "禁用简写 -> 必写全称" 格式');
    }
    return text.startsWith("- ") ? text : `- ${text.replace(/^[-*]\s*/, "")}`;
  }
  if (target === "memory") {
    let cleanBody = text.replace(/^[-*]\s*/, "").trim();
    if (sampleSize !== null && Number.isFinite(sampleSize) && sampleSize < MIN_STRATEGY_SAMPLE_SIZE && !cleanBody.includes("[小样本")) {
      cleanBody = `[小样本 n=${sampleSize}·待观察] ${cleanBody}`;
    }
    if (!EXPIRY_RE.test(cleanBody)) {
      const exp = expiresArg || addDays(today, DEFAULT_MEMORY_TTL_DAYS);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(exp)) {
        throw new Error(`无效 --expires 日期格式: "${exp}"，须为 YYYY-MM-DD`);
      }
      return `- ${cleanBody} 〔至 ${exp}〕`;
    }
    return `- ${cleanBody}`;
  }
  if (target === "strategy") {
    return text.startsWith("- ") ? text : `- ${text.replace(/^[-*]\s*/, "")}`;
  }
  if (target === "funnel") {
    if (!text.startsWith("|") || !text.endsWith("|")) {
      throw new Error(`funnel 行须为完整 Markdown 表格行（首尾带 |），精确 ${FUNNEL_EXPECTED_COLS} 列`);
    }
    const pipeCount = countUnescapedPipes(text);
    const colCount = pipeCount - 1;
    if (colCount !== FUNNEL_EXPECTED_COLS) {
      throw new Error(`funnel 行列数错误：期望 ${FUNNEL_EXPECTED_COLS} 列（| 批次/日期 | 渠道 | 岗位族 | 话术/简历版 | 触达 | 已读 | 回复 | 发简历 | 约面 | 观察截止日 | 主卡段与病因归因 |），实际 ${colCount} 列`);
    }
    return text;
  }
  return text;
}

export function proposeChange({
  profilePath,
  revision,
  target,
  op,
  line = 0,
  content = "",
  reason = "",
  expires = "",
  evidenceType = "",
  sampleSize = null,
  windowDays = null,
  proposalFile = "",
  stateDir = "",
  today = "",
}) {
  if (!revision || !String(revision).trim()) {
    const err = new Error("必须先运行 read 获取 --revision，禁止无版本凭据直接提议");
    err.exitCode = 1;
    throw err;
  }
  if (!VALID_TARGETS.has(target)) {
    const err = new Error(`不支持的 --target "${target}"，可选: strategy|memory|constraint|funnel`);
    err.exitCode = 1;
    throw err;
  }
  if (!VALID_OPS.has(op)) {
    const err = new Error(`不支持的 --op "${op}"，可选: add|replace|remove`);
    err.exitCode = 1;
    throw err;
  }
  if (!reason || !String(reason).trim()) {
    const err = new Error("必须提供 --reason，说明依据哪次 HR 反馈/面试/侦察/纠偏");
    err.exitCode = 1;
    throw err;
  }

  if (target === "strategy") {
    if (!VALID_EVIDENCE_TYPES.has(evidenceType)) {
      const err = new Error("--target strategy 必须显式指定 --evidence-type user_explicit | data_verified");
      err.exitCode = 1;
      throw err;
    }
  }

  const absProfile = path.resolve(profilePath);
  const raw = fs.readFileSync(absProfile, "utf8");
  const currentRev = computeRevision(raw);
  if (String(revision).trim() !== currentRev) {
    const err = new Error(`revision 冲突：传入 ${revision}，当前文件已是 ${currentRev}，请重跑 read 后再提议`);
    err.exitCode = 2;
    throw err;
  }

  const lines = raw.split(/\r?\n/);
  const sectionRange = findSectionRange(lines, target);
  let beforeLine = null;
  if (op === "replace" || op === "remove") {
    if (!sectionRange) {
      const err = new Error(`未在画像中找到目标节 "${target}"，无法执行 ${op}`);
      err.exitCode = 1;
      throw err;
    }
    const idx = Number(line) - 1;
    // 严格校验 --line 落在目标二级标题节 [start+1, end) 行区间内，杜绝跨节误删
    if (!Number.isInteger(idx) || idx <= sectionRange.start || idx >= sectionRange.end) {
      const err = new Error(
        `跨节越界拒绝：--line ${line} 不在 "${target}" 节的有效行区间 [${sectionRange.start + 2}, ${sectionRange.end}] 内！`,
      );
      err.exitCode = 1;
      throw err;
    }
    beforeLine = lines[idx];
  }

  const curDate = todayStr(today);
  const formattedContent = normalizeProposalContent(
    target,
    op,
    content,
    expires,
    curDate,
    sampleSize !== null && sampleSize !== "" ? Number(sampleSize) : null,
  );
  const dirs = resolveEvolveDirs(absProfile, stateDir);
  cleanupStaleProposals(dirs.pendingDir);

  const proposalId = `prop-${curDate.replace(/-/g, "")}-${crypto.randomBytes(4).toString("hex")}`;
  const proposal = {
    proposal_id: proposalId,
    status: "pending",
    created_at: new Date().toISOString(),
    profile_path: absProfile,
    base_revision: currentRev,
    target,
    op,
    line: op === "add" ? null : Number(line),
    anchor_text: beforeLine,
    evidence_type: evidenceType || null,
    sample_size: sampleSize !== null && sampleSize !== "" ? Number(sampleSize) : null,
    window_days: windowDays !== null && windowDays !== "" ? Number(windowDays) : null,
    content: formattedContent,
    reason: String(reason).trim(),
    diff_preview: {
      before: beforeLine,
      after: op === "remove" ? "(删除该行)" : formattedContent,
    },
  };

  const outPath = proposalFile
    ? path.resolve(proposalFile)
    : path.join(dirs.pendingDir, `${proposalId}.json`);
  ensureDir(path.dirname(outPath));
  atomicWrite(outPath, JSON.stringify(proposal, null, 2) + "\n");

  return { ok: true, proposal_path: outPath, proposal };
}

function findQualifierBlockInsertAt(lines, range) {
  let inBlock = false;
  let blockLevel = 0;
  let lastRuleOrHeaderIdx = -1;
  for (let i = range.start + 1; i < range.end; i += 1) {
    const t = lines[i].trim();
    if (!t || t.startsWith("<!--")) continue;
    const hMatch = t.match(/^(#{1,6})\s+(.*)$/);
    if (hMatch) {
      if (/^(?:\d+[.、]?\s*)?必写限定词/.test(hMatch[2].trim())) {
        inBlock = true;
        blockLevel = hMatch[1].length;
        lastRuleOrHeaderIdx = i;
        continue;
      }
      if (inBlock) break;
      continue;
    }
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(t)) {
      if (inBlock) break;
      continue;
    }
    if (!inBlock && /^(?:[-*]\s*)?\*{0,2}必写限定词.*[:：]\s*$/.test(t)) {
      inBlock = true;
      blockLevel = 0;
      lastRuleOrHeaderIdx = i;
      continue;
    }
    if (!inBlock) continue;
    if (/^(?:[-*]\s*)?.+?\s*(?:->|→)\s*.+?$/.test(t) || (t.startsWith("|") && t.endsWith("|"))) {
      lastRuleOrHeaderIdx = i;
      continue;
    }
    if (blockLevel === 0 && /^[-*]\s+/.test(t)) break;
  }
  return lastRuleOrHeaderIdx !== -1 ? lastRuleOrHeaderIdx + 1 : -1;
}

export function appendSectionEntry(lines, target, newLine) {
  let range = findSectionRange(lines, target);
  if (!range) {
    lines.push("", SECTION_HEADINGS[target], "");
    range = findSectionRange(lines, target);
  }
  // 防重：同节已存在完全相同行时不重复追加
  for (let i = range.start + 1; i < range.end; i += 1) {
    if (lines[i].trim() === newLine.trim()) return false;
  }
  if (target === "constraint") {
    const qInsert = findQualifierBlockInsertAt(lines, range);
    if (qInsert !== -1) {
      lines.splice(qInsert, 0, newLine);
      return true;
    }
  }
  let insertAt = range.end;
  if (target === "funnel") {
    const logIdx = findLogHeadingLine(lines, range);
    if (logIdx !== -1) insertAt = logIdx;
  }
  while (insertAt > range.start + 1 && (lines[insertAt - 1].trim() === "" || /^(?:-{3,}|\*{3,}|_{3,})$/.test(lines[insertAt - 1].trim()))) {
    insertAt -= 1;
  }
  lines.splice(insertAt, 0, newLine);
  return true;
}

function appendAuditLog(lines, message) {
  let fRange = findSectionRange(lines, "funnel");
  if (!fRange) {
    lines.push("", SECTION_HEADINGS.funnel, "", "### 演化日志");
    fRange = findSectionRange(lines, "funnel");
  }
  let logIdx = findLogHeadingLine(lines, fRange);
  if (logIdx === -1) {
    lines.splice(fRange.end, 0, "", "### 演化日志");
    logIdx = findLogHeadingLine(lines, findSectionRange(lines, "funnel"));
  }
  const stamp = new Date().toISOString().slice(0, 19).replace("T", " ");
  lines.splice(logIdx + 1, 0, `- [${stamp}] ${message}`);
}

export function applyProposal({ profilePath, proposalRef, allowRebase = false, stateDir = "" }) {
  const absProfile = path.resolve(profilePath);
  const dirs = resolveEvolveDirs(absProfile, stateDir);

  let proposalPath = path.resolve(proposalRef);
  if (!fs.existsSync(proposalPath)) {
    proposalPath = path.join(dirs.pendingDir, proposalRef.endsWith(".json") ? proposalRef : `${proposalRef}.json`);
  }
  if (!fs.existsSync(proposalPath)) {
    const err = new Error(`找不到提议单: ${proposalRef}`);
    err.exitCode = 1;
    throw err;
  }

  return withFileLock(dirs.lockFile, () => {
    const proposal = JSON.parse(fs.readFileSync(proposalPath, "utf8"));
    const raw = fs.readFileSync(absProfile, "utf8");
    const currentRev = computeRevision(raw);
    const rebased = currentRev !== proposal.base_revision;

    if (rebased && !allowRebase) {
      const err = new Error(`revision 冲突：提议单基于 ${proposal.base_revision}，当前画像已变为 ${currentRev}。如确认系同批其他提议单合入所致，请加 --allow-rebase 按内容锚点安全合入，或重跑 read 重新提议。`);
      err.exitCode = 2;
      throw err;
    }

    const lines = raw.split(/\r?\n/);
    if (proposal.op === "add") {
      appendSectionEntry(lines, proposal.target, proposal.content);
    } else {
      const range = findSectionRange(lines, proposal.target);
      if (!range) {
        const err = new Error(`目标节 "${proposal.target}" 不存在，拒绝应用`);
        err.exitCode = 2;
        throw err;
      }
      let targetIdx = -1;
      if (!rebased && proposal.line >= 1 && proposal.line - 1 > range.start && proposal.line - 1 < range.end) {
        if (lines[proposal.line - 1] === proposal.anchor_text) {
          targetIdx = proposal.line - 1;
        }
      }
      if (targetIdx === -1 && proposal.anchor_text !== null) {
        const matches = [];
        for (let i = range.start + 1; i < range.end; i += 1) {
          if (lines[i] === proposal.anchor_text) matches.push(i);
        }
        if (matches.length !== 1) {
          const err = new Error(`内容锚点无法唯一匹配目标节 "${proposal.target}" 中的原行（命中 ${matches.length} 处），拒绝应用以防误改`);
          err.exitCode = 2;
          throw err;
        }
        targetIdx = matches[0];
      }
      if (targetIdx === -1) {
        const err = new Error(`无法定位提议单目标行，拒绝应用`);
        err.exitCode = 2;
        throw err;
      }
      if (proposal.op === "replace") lines[targetIdx] = proposal.content;
      else if (proposal.op === "remove") lines.splice(targetIdx, 1);
    }

    ensureDir(dirs.backupDir);
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const backupPath = path.join(dirs.backupDir, `${path.basename(absProfile)}.${ts}.${currentRev}.bak`);
    fs.writeFileSync(backupPath, raw, "utf8");
    pruneOldBackups(dirs.backupDir);

    appendAuditLog(lines, `${proposal.proposal_id} (${proposal.target}/${proposal.op}${rebased ? "·rebased" : ""}): ${proposal.reason}`);
    const nextRaw = lines.join("\n");
    atomicWrite(absProfile, nextRaw);
    fs.unlinkSync(proposalPath);

    return {
      ok: true,
      applied_proposal_id: proposal.proposal_id,
      rebased,
      backup_path: backupPath,
      previous_revision: currentRev,
      new_revision: computeRevision(nextRaw),
    };
  });
}

export function pruneExpired({ profilePath, revision, stateDir = "", today = "" }) {
  if (!revision || !String(revision).trim()) {
    const err = new Error("必须先运行 read 获取 --revision");
    err.exitCode = 1;
    throw err;
  }
  const absProfile = path.resolve(profilePath);
  const dirs = resolveEvolveDirs(absProfile, stateDir);

  return withFileLock(dirs.lockFile, () => {
    const raw = fs.readFileSync(absProfile, "utf8");
    const currentRev = computeRevision(raw);
    if (String(revision).trim() !== currentRev) {
      const err = new Error(`revision 冲突：传入 ${revision}，当前文件已是 ${currentRev}`);
      err.exitCode = 2;
      throw err;
    }

    const curDate = todayStr(today);
    const lines = raw.split(/\r?\n/);
    const mRange = findSectionRange(lines, "memory");
    const pruned = [];
    if (mRange) {
      for (let i = mRange.end - 1; i > mRange.start; i -= 1) {
        const t = lines[i].trim();
        if (!t.startsWith("- ")) continue;
        const m = t.match(EXPIRY_RE);
        if (m && m[1] < curDate) {
          pruned.unshift(t.slice(2).trim());
          lines.splice(i, 1);
        }
      }
    }

    if (pruned.length === 0) {
      return { ok: true, pruned_count: 0, pruned: [], revision: currentRev };
    }

    ensureDir(dirs.backupDir);
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const backupPath = path.join(dirs.backupDir, `${path.basename(absProfile)}.${ts}.${currentRev}.bak`);
    fs.writeFileSync(backupPath, raw, "utf8");
    pruneOldBackups(dirs.backupDir);

    appendAuditLog(lines, `prune-expired 清理了 ${pruned.length} 条过期市场观察（截止 ${curDate}）`);
    const nextRaw = lines.join("\n");
    atomicWrite(absProfile, nextRaw);

    return {
      ok: true,
      pruned_count: pruned.length,
      pruned,
      backup_path: backupPath,
      previous_revision: currentRev,
      new_revision: computeRevision(nextRaw),
    };
  });
}

function parseArgs(argv) {
  const args = {
    cmd: argv[0] || "",
    profile: "",
    ledger: "",
    revision: "",
    target: "",
    op: "",
    line: 0,
    content: "",
    reason: "",
    expires: "",
    evidenceType: "",
    sampleSize: null,
    windowDays: null,
    proposal: "",
    proposalFile: "",
    allowRebase: false,
    stateDir: "",
    today: "",
    help: false,
  };
  for (let i = 1; i < argv.length; i += 1) {
    const t = argv[i];
    if (t === "--help" || t === "-h") args.help = true;
    else if (t === "--allow-rebase") args.allowRebase = true;
    else if (t === "--profile") args.profile = argv[++i];
    else if (t === "--ledger") args.ledger = argv[++i];
    else if (t === "--revision") args.revision = argv[++i];
    else if (t === "--target") args.target = argv[++i];
    else if (t === "--op") args.op = argv[++i];
    else if (t === "--line") args.line = Number(argv[++i]);
    else if (t === "--content") args.content = argv[++i];
    else if (t === "--reason") args.reason = argv[++i];
    else if (t === "--expires") args.expires = argv[++i];
    else if (t === "--evidence-type") args.evidenceType = argv[++i];
    else if (t === "--sample-size") args.sampleSize = argv[++i];
    else if (t === "--window-days") args.windowDays = argv[++i];
    else if (t === "--proposal") args.proposal = argv[++i];
    else if (t === "--proposal-file") args.proposalFile = argv[++i];
    else if (t === "--state-dir") args.stateDir = argv[++i];
    else if (t === "--today") args.today = argv[++i];
    else throw new Error(`未知参数: ${t}`);
  }
  return args;
}

function printHelp() {
  process.stdout.write(
    [
      "profile_evolve.mjs — 候选人画像自学习演化引擎 v4 (Node.js 22.5+ 零依赖)",
      "",
      "子命令:",
      "  read          --profile <画像> [--ledger <台账>] [--today YYYY-MM-DD] [--state-dir <目录>]",
      "  propose       --profile <画像> --revision <REV> --target strategy|memory|constraint|funnel",
      "                --op add|replace|remove [--line N] --content \"...\" --reason \"...\"",
      "                [--evidence-type user_explicit|data_verified] [--sample-size N] [--window-days D]",
      "                [--expires YYYY-MM-DD] [--proposal-file <路径>] [--state-dir <目录>]",
      "  apply         --profile <画像> --proposal <提议ID或JSON路径> [--allow-rebase] [--state-dir <目录>]",
      "  prune-expired --profile <画像> --revision <REV> [--today YYYY-MM-DD] [--state-dir <目录>]",
    ].join("\n") + "\n",
  );
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, error: err.message }, null, 2) + "\n");
    process.exit(1);
  }

  if (!args.cmd || args.help || args.cmd === "--help" || args.cmd === "-h") {
    printHelp();
    process.exit(0);
  }

  try {
    let out;
    if (args.cmd === "read") {
      if (!args.profile) throw new Error("read 需要提供 --profile");
      out = readProfile(args.profile, { ledgerPath: args.ledger, today: args.today, stateDir: args.stateDir });
    } else if (args.cmd === "propose") {
      if (!args.profile) throw new Error("propose 需要提供 --profile");
      out = proposeChange({
        profilePath: args.profile,
        revision: args.revision,
        target: args.target,
        op: args.op,
        line: args.line,
        content: args.content,
        reason: args.reason,
        expires: args.expires,
        evidenceType: args.evidenceType,
        sampleSize: args.sampleSize,
        windowDays: args.windowDays,
        proposalFile: args.proposalFile,
        stateDir: args.stateDir,
        today: args.today,
      });
    } else if (args.cmd === "apply") {
      if (!args.profile || !args.proposal) throw new Error("apply 需要提供 --profile 与 --proposal");
      out = applyProposal({
        profilePath: args.profile,
        proposalRef: args.proposal,
        allowRebase: args.allowRebase,
        stateDir: args.stateDir,
      });
    } else if (args.cmd === "prune-expired") {
      if (!args.profile) throw new Error("prune-expired 需要提供 --profile");
      out = pruneExpired({
        profilePath: args.profile,
        revision: args.revision,
        stateDir: args.stateDir,
        today: args.today,
      });
    } else {
      throw new Error(`未知子命令: "${args.cmd}"`);
    }
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    process.exit(0);
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, error: err.message }, null, 2) + "\n");
    process.exit(err.exitCode || 1);
  }
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntry) {
  main();
}
