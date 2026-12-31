#!/usr/bin/env node
/**
 * boss_recon.mjs — 零第三方依赖 BOSS 直聘低频只读侦察引擎（纯 Node.js 22+ 原生 CDP WebSocket）
 *
 * 致谢、上游追踪基线与合规声明：
 *   本脚本的只读端点路径及城市/薪资/经验/学历/规模/行业/融资阶段/求职类型字典
 *   参考自开源项目 https://github.com/can4hou6joeng4/boss-agent-cli（参考基线版本：v4.2.22，MIT License）。
 *   上游对应文件：
 *     - src/boss_agent_cli/api/boss.yaml（只读端点路径、查询参数名与筛选字典码表）
 *     - src/boss_agent_cli/api/browser_client.py（页面同源 fetch 携带 __zp_stoken__ 思路与风控码 31/32/35/36/37）
 *   完整上游同步追踪指南与 MIT 许可证全文见同工作流根目录 THIRD_PARTY_NOTICES.md。
 *   MIT License — Copyright (c) boss-agent-cli contributors (can4hou6joeng4/boss-agent-cli).
 *   Permission is hereby granted, free of charge, to any person obtaining a copy of this software
 *   and associated documentation files to deal in the Software without restriction (see THIRD_PARTY_NOTICES.md).
 *   本实现彻底移除了全部写操作接口（无打招呼、无投递、无发消息、无换联系方式、
 *   无 welfare 炸弹参数、无 active=today/3d 隐式连拉详情），仅保留低频只读查询。
 *
 * 运行要求：Node.js 22.5+（推荐共议标准环境 Node 24+，内置 node:sqlite、全局 WebSocket 与 fetch）。
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import crypto from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { extractBannedTermsFromProfileAndLedger } from "./profile_evolve.mjs";

// ── 常量与风控硬红线 ────────────────────────────────────────────────
const DEFAULT_PORT = 9222;
const DEFAULT_BASE_URL = "https://www.zhipin.com";
const DEFAULT_ENTRY_URL = `${DEFAULT_BASE_URL}/web/geek/jobs`;
const DEFAULT_CACHE_TTL_HOURS = 6;
const MIN_INTERVAL_SECONDS = 45; // 硬编码下限，即使传入 --fast-test 也不允许低于 45s
const MAX_INTERVAL_SECONDS = 75;
const WINDOW_MINUTES = 15;
const MAX_REQUESTS_PER_WINDOW = 5;
const RISK_CODES = new Set([31, 32, 35, 36, 37]);
const RISK_HTTP_STATUS = new Set([403, 429]);
const VERIFY_URL_RE = /(safe\/verify|verify-slider|captcha|\/web\/user\/\?.*verify|passport.*verify|security-check)/i;
const LOGIN_URL_RE = /(\/web\/user\/|\/login)/i;

// ── 完整筛选字典（提取自 boss-agent-cli boss.yaml, MIT） ───────────
export const DICTIONARIES = {
  city: {
    北京: "101010100", 上海: "101020100", 广州: "101280100", 深圳: "101280600",
    杭州: "101210100", 成都: "101270100", 南京: "101190100", 武汉: "101200100",
    西安: "101110100", 苏州: "101190400", 长沙: "101250100", 郑州: "101180100",
    重庆: "101040100", 天津: "101030100", 合肥: "101220100", 厦门: "101230200",
    济南: "101120100", 青岛: "101120200", 大连: "101070200", 宁波: "101210400",
    福州: "101230100", 东莞: "101281600", 珠海: "101280700", 佛山: "101280800",
    昆明: "101290100", 贵阳: "101260100", 太原: "101100100", 南昌: "101240100",
    南宁: "101300100", 石家庄: "101090100", 哈尔滨: "101050100", 长春: "101060100",
    沈阳: "101070100", 海口: "101310100", 兰州: "101160100", 乌鲁木齐: "101130100",
    无锡: "101190200", 常州: "101191100", 温州: "101210700", 惠州: "101280300",
    嘉兴: "101210300", 徐州: "101190800", 香港: "101320100", 全国: "100010000",
  },
  salary: {
    "3K以下": "402", "3-5K": "403", "5-10K": "404",
    "10-20K": "405", "20-50K": "406", "50K以上": "407", "10-15K": "405",
  },
  experience: {
    经验不限: "101", 应届: "102", 在校生: "108", "1年以内": "103",
    "1-3年": "104", "3-5年": "105", "5-10年": "106", "10年以上": "107",
  },
  education: {
    初中及以下: "209", "中专/中技": "208", 高中: "206",
    大专: "202", 本科: "203", 硕士: "204", 博士: "205",
  },
  scale: {
    "0-20人": "301", "20-99人": "302", "100-499人": "303",
    "500-999人": "304", "1000-9999人": "305", "10000人以上": "306",
  },
  stage: {
    不限: "0", 未融资: "801", 天使轮: "802", A轮: "803", B轮: "804",
    C轮: "805", D轮及以上: "806", 已上市: "807", 不需要融资: "808",
  },
  job_type: {
    全职: "1901", 兼职: "1903", 实习: "1902",
  },
  industry: {
    不限: "0", 电子商务: "100001", 游戏: "100002", 社交网络与媒体: "100003",
    广告营销: "100004", 大数据: "100005", 医疗健康: "100006", "生活服务(O2O)": "100007",
    在线教育: "100012", 企业服务: "100015", 新零售: "100017", 智能硬件: "100018",
    互联网: "100020", 计算机软件: "100021", 计算机硬件: "100022", 计算机服务: "100023",
    "通信/网络设备": "100024", "运营商/增值服务": "100025", "电子/半导体/集成电路": "100026",
    人工智能: "100028", 云计算: "100029", 物联网: "100030", "广告/公关/会展": "100101",
    "广播/影视": "100103", "文化艺术/娱乐": "100104", 银行: "100201", 保险: "100202",
    互联网金融: "100206", "投资/融资": "100207", "租赁/拍卖/典当/担保": "100208",
    财富管理: "100209", 其他金融业: "100210", 学前教育: "100301", "学校/学历教育": "100302",
    "培训/辅导机构": "100303", "学术/科研": "100304", 职业培训: "100305", 医疗服务: "100402",
    医疗器械: "100403", 医美服务: "100404", 医药批发零售: "100406", "交通/运输": "100501",
    "批发/零售": "100503", 即时配送: "100505", 快递: "100506", 公路物流: "100507",
    装卸搬运和仓储业: "100510", 客运服务: "100511", 咨询: "100601", 法律: "100602",
    人力资源服务: "100604", "检测/认证": "100606", 其他专业服务: "100608",
    房地产开发经营: "100701", 装修装饰: "100704", 建筑材料: "100705",
    "房地产中介/租赁": "100706", 土木工程: "100709", "汽车研发/制造": "100801",
    汽车零部件: "100802", "4S店/后市场": "100803", 新能源汽车: "100804",
    汽车经销商: "100806", 汽车后市场: "100807", "机械设备/机电/重工": "100901",
    "仪器仪表/工业自动化": "100902", 通用设备: "100906", 专用设备: "100907",
    "电气机械/器材": "100908", 金属制品: "100909", "化学原料/化学制品": "100912",
    仪器仪表: "100913", 自动化设备: "100914", 新材料: "100916", 其他制造业: "100917",
    "食品/饮料/烟酒": "101001", 日化: "101002", "服装/纺织": "101003", "珠宝/首饰": "101006",
    "家具/家居": "101009", 家用电器: "101010", 进出口贸易: "101012", 餐饮: "101101",
    "酒店/民宿": "101102", "旅游/景区": "101103", 其他生活服务: "101106",
    "休闲/娱乐": "101107", "电力/热力/燃气/水利": "101205", 新能源: "101206",
    光伏: "101208", 储能: "101209", 其他新能源: "101212", "政府/公共事业": "101301",
    其他行业: "101304", "智能硬件/消费电子": "101401", "半导体/芯片": "101405",
    "电子/硬件开发": "101406",
  },
};

export function resolveDictCode(dictName, input) {
  if (input === undefined || input === null || input === "") return "";
  const raw = String(input).trim();
  const table = DICTIONARIES[dictName];
  if (!table) throw new Error(`未知字典: ${dictName}`);
  if (Object.prototype.hasOwnProperty.call(table, raw)) return table[raw];
  if (/^\d+$/.test(raw)) return raw;
  throw new Error(`未知 ${dictName} 取值: "${raw}"`);
}

// ── 目录解析（统一收纳在 ~/.codiscuss/job-hunter/，不污染 HOME 根目录；兼容平滑迁移旧路径） ──
export function resolvePaths(opts = {}) {
  const home = os.homedir();
  const stateDir = opts.stateDir
    ? path.resolve(opts.stateDir)
    : path.join(home, ".codiscuss", "job-hunter");

  const defaultNewProfile = path.join(stateDir, "chrome-alt-profile");
  const legacySubProfile = path.join(stateDir, "codiscuss-boss-alt-profile");
  const legacyStateProfile = path.join(home, ".codiscuss-boss-alt", "codiscuss-boss-alt-profile");
  const legacyAltProfile = path.join(home, ".boss-chrome-alt");

  let profileDir;
  let reusedLegacyProfile = false;
  if (opts.profileDir) {
    profileDir = path.resolve(opts.profileDir);
  } else if (fs.existsSync(defaultNewProfile)) {
    profileDir = defaultNewProfile;
  } else if (fs.existsSync(legacySubProfile)) {
    profileDir = legacySubProfile;
    reusedLegacyProfile = true;
  } else if (fs.existsSync(legacyStateProfile)) {
    profileDir = legacyStateProfile;
    reusedLegacyProfile = true;
  } else if (fs.existsSync(legacyAltProfile)) {
    profileDir = legacyAltProfile;
    reusedLegacyProfile = true;
  } else {
    profileDir = defaultNewProfile;
  }

  return {
    stateDir,
    profileDir,
    reusedLegacyProfile,
    cacheDbPath: path.join(stateDir, "cache.sqlite"),
    riskLockPath: path.join(stateDir, "risk_lock.json"),
    accountGuardPath: path.join(stateDir, "account_guard.json"),
    sessionMetaPath: path.join(stateDir, "session_meta.json"),
  };
}

// ── 账号指纹防串主号锁（绝不存明文 Cookie / 手机号） ───────────────────
const SELF_SCRIPT_PATH = fileURLToPath(import.meta.url);
const MAIN_ACCOUNT_SCAN_WARNING = "⚠️ 请务必用【备用侦察小号】扫码！严禁在此窗口扫码登录你的求职主号！";
const STOKEN_REFRESH_THRESHOLD_MINUTES = 20;

export function computeAccountFingerprint(zpData = {}) {
  // 严禁使用姓名首字+长度作为指纹；只允许使用稳定唯一 ID（encryptUserId 或数字 userId）
  const encryptId = typeof zpData.encryptUserId === "string" ? zpData.encryptUserId.trim() : "";
  const numericId = zpData.userId !== undefined && zpData.userId !== null && /^\d+$/.test(String(zpData.userId).trim())
    ? String(zpData.userId).trim()
    : "";
  const stableId = encryptId || numericId;
  if (!stableId) return null;
  const display = String(zpData.showName || zpData.name || "").trim();
  const hash = crypto.createHash("sha256").update(`boss-alt-guard:${stableId}`, "utf8").digest("hex").slice(0, 16);
  const idTail = stableId.length >= 4 ? `ID尾号:${stableId.slice(-4)}` : "";
  const baseMask = display
    ? (display.length >= 3 ? `${display[0]}*${display.slice(-1)}` : `${display[0]}*`)
    : "已登录账号";
  const maskedDisplay = idTail ? `${baseMask}（${idTail}）` : baseMask;
  return { fingerprint: hash, masked_display: maskedDisplay, id_kind: encryptId ? "encryptUserId" : "userId" };
}

export function readAccountGuard(guardPath) {
  if (!fs.existsSync(guardPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(guardPath, "utf8"));
  } catch {
    return { status: "corrupted", reason: "account_guard.json 损坏或无法解析，保守拒绝（严禁自动覆盖重绑）" };
  }
}

export function checkOrRecordAccountGuard(guardPath, zpData) {
  const existing = readAccountGuard(guardPath);
  if (existing && existing.status === "corrupted") {
    return {
      ok: false,
      code: "ACCOUNT_GUARD_CORRUPTED",
      status: "corrupted",
      message: `ACCOUNT_GUARD_CORRUPTED: ${existing.reason}`,
    };
  }
  const info = computeAccountFingerprint(zpData);
  if (!info) {
    return {
      ok: false,
      code: "ACCOUNT_MISSING_STABLE_ID",
      status: "missing_stable_id",
      message: "ACCOUNT_MISSING_STABLE_ID: 接口未返回稳定唯一用户 ID（encryptUserId / userId），按异常/未登录拒绝，严禁用姓名首字凑指纹。",
    };
  }
  ensureDir(path.dirname(guardPath));
  if (!existing || !existing.fingerprint) {
    // 废除首次自动静默绑定！首次必须设为 pending_first_confirm 等用户人工确认
    const payload = {
      status: "pending_first_confirm",
      fingerprint: null,
      detected_fingerprint: info.fingerprint,
      detected_masked_display: info.masked_display,
      detected_at: new Date().toISOString(),
    };
    fs.writeFileSync(guardPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
    return {
      ok: false,
      code: "ACCOUNT_FIRST_CONFIRM_REQUIRED",
      status: "pending_first_confirm",
      detected_fingerprint: info.fingerprint,
      detected_masked_display: info.masked_display,
      confirm_command: `node "${SELF_SCRIPT_PATH}" confirm-account`,
      message: `当前 9222 浏览器登录的是【${info.masked_display}】，请目视打开的 9222 窗口确认这确实是你的【备用侦察小号】而非求职主号后，运行 node "${SELF_SCRIPT_PATH}" confirm-account 完成首次绑定！`,
    };
  }
  if (existing.fingerprint !== info.fingerprint) {
    const payload = {
      ...existing,
      status: "pending_confirm",
      detected_fingerprint: info.fingerprint,
      detected_masked_display: info.masked_display,
      detected_at: new Date().toISOString(),
    };
    fs.writeFileSync(guardPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
    return {
      ok: false,
      code: "ACCOUNT_CHANGED_GUARD",
      status: "account_changed",
      expected_fingerprint: existing.fingerprint,
      detected_fingerprint: info.fingerprint,
      detected_masked_display: info.masked_display,
      message: `ACCOUNT_CHANGED_GUARD: 检测到 9222 小号窗口登录账号指纹已变化（原 ${existing.masked_display || existing.fingerprint} → 现 ${info.masked_display}）！${MAIN_ACCOUNT_SCAN_WARNING} 如确认当前确为备用小号，请显式运行 confirm-account 解锁。`,
    };
  }
  if (existing.status === "pending_confirm" || existing.status === "pending_first_confirm") {
    return {
      ok: false,
      code: existing.status === "pending_first_confirm" ? "ACCOUNT_FIRST_CONFIRM_REQUIRED" : "ACCOUNT_CHANGED_GUARD",
      status: existing.status,
      confirm_command: `node "${SELF_SCRIPT_PATH}" confirm-account`,
      message: `账号绑定待人工确认（当前检测到【${existing.detected_masked_display || info.masked_display}】），请目视 9222 窗口确认确为备用小号后运行 node "${SELF_SCRIPT_PATH}" confirm-account。`,
    };
  }
  return { ok: true, status: "matched", fingerprint: info.fingerprint, masked_display: info.masked_display };
}

export function confirmAccountGuard(guardPath) {
  const existing = readAccountGuard(guardPath);
  if (!existing) {
    return { ok: false, confirmed: false, message: "尚无 account_guard.json，请先运行 doctor 检测登录态后再确认绑定" };
  }
  if (existing.status === "corrupted") {
    return { ok: false, confirmed: false, code: "ACCOUNT_GUARD_CORRUPTED", message: existing.reason };
  }
  const nextFp = existing.detected_fingerprint || existing.fingerprint;
  if (!nextFp) {
    return { ok: false, confirmed: false, message: "待确认账号缺少稳定指纹，请先运行 doctor 重新探测" };
  }
  const nextDisplay = existing.detected_masked_display || existing.masked_display || "已确认小号";
  const payload = {
    status: "confirmed",
    fingerprint: nextFp,
    masked_display: nextDisplay,
    confirmed_at: new Date().toISOString(),
  };
  ensureDir(path.dirname(guardPath));
  fs.writeFileSync(guardPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
  return { ok: true, confirmed: true, fingerprint: nextFp, masked_display: nextDisplay };
}

export function syncSessionMetaOnBrowserStart(sessionMetaPath, browserStatus, nowMs = Date.now()) {
  if (!browserStatus || browserStatus.already_running !== false) {
    return false;
  }
  ensureDir(path.dirname(sessionMetaPath));
  fs.writeFileSync(sessionMetaPath, JSON.stringify({ started_at: nowMs }, null, 2) + "\n", "utf8");
  return true;
}

function getSessionAgeMinutes(sessionMetaPath, startedFresh) {
  ensureDir(path.dirname(sessionMetaPath));
  const now = Date.now();
  if (startedFresh || !fs.existsSync(sessionMetaPath)) {
    fs.writeFileSync(sessionMetaPath, JSON.stringify({ started_at: now }, null, 2) + "\n", "utf8");
    return 0;
  }
  try {
    const meta = JSON.parse(fs.readFileSync(sessionMetaPath, "utf8"));
    return Math.max(0, Math.floor((now - Number(meta.started_at || now)) / 60000));
  } catch {
    fs.writeFileSync(sessionMetaPath, JSON.stringify({ started_at: now }, null, 2) + "\n", "utf8");
    return 0;
  }
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

// ── 风控锁 ──────────────────────────────────────────────────────────
export function readRiskLock(riskLockPath) {
  if (!fs.existsSync(riskLockPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(riskLockPath, "utf8"));
  } catch {
    return { locked: true, reason: "risk_lock.json 存在但无法解析，保守锁定" };
  }
}

export function writeRiskLock(riskLockPath, info) {
  ensureDir(path.dirname(riskLockPath));
  const payload = {
    locked: true,
    locked_at: new Date().toISOString(),
    ...info,
  };
  fs.writeFileSync(riskLockPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
  return payload;
}

export function clearRiskLock(riskLockPath) {
  if (fs.existsSync(riskLockPath)) {
    fs.unlinkSync(riskLockPath);
    return true;
  }
  return false;
}

export function isRiskResponse({ httpStatus, code, pageUrl, rawJsonMissing, leftZhipinDomain } = {}) {
  if (RISK_HTTP_STATUS.has(Number(httpStatus))) {
    return `HTTP ${httpStatus} 风控/限流响应`;
  }
  if (code !== undefined && code !== null && RISK_CODES.has(Number(code))) {
    return `平台响应风控错误码 code=${code}`;
  }
  if (pageUrl && VERIFY_URL_RE.test(String(pageUrl))) {
    return `页面跳转到安全验证页: ${pageUrl}`;
  }
  if (leftZhipinDomain) {
    return `页面已离开 zhipin.com 业务域: ${pageUrl || "unknown"}`;
  }
  if (rawJsonMissing) {
    return "接口返回非 JSON 内容（可能为安全验证 HTML 或拦截页），保守上锁";
  }
  return null;
}

// ── SQLite 缓存与跨进程限速账本 ─────────────────────────────────────
function runInImmediateTransaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    throw err;
  }
}

export function backfillSeenJobsFromCache(db) {
  return runInImmediateTransaction(db, () => {
    const rows = db.prepare("SELECT payload, created_at FROM cache WHERE kind = 'search' ORDER BY created_at ASC").all();
    const upsert = db.prepare(`
      INSERT INTO seen_jobs (job_id, first_seen_at, last_seen_at, company, job_name)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(job_id) DO UPDATE SET
        first_seen_at = MIN(seen_jobs.first_seen_at, excluded.first_seen_at),
        last_seen_at = MAX(seen_jobs.last_seen_at, excluded.last_seen_at),
        company = COALESCE(NULLIF(excluded.company, ''), seen_jobs.company),
        job_name = COALESCE(NULLIF(excluded.job_name, ''), seen_jobs.job_name)
    `);
    let backfilled = 0;
    for (const row of rows) {
      let parsed;
      try {
        parsed = JSON.parse(row.payload);
      } catch {
        continue;
      }
      const jobs = Array.isArray(parsed?.jobs) ? parsed.jobs : [];
      const ts = Number(row.created_at) || Date.now();
      for (const job of jobs) {
        const jobId = String(job?.job_id || "").trim();
        if (!jobId) continue;
        upsert.run(jobId, ts, ts, String(job?.company || ""), String(job?.job_name || ""));
        backfilled += 1;
      }
    }
    return backfilled;
  });
}

export function markAndSummarizeSeenJobs(db, jobs, { nowMs = Date.now(), isCacheHit = false, cacheCreatedAtMs = null } = {}) {
  const list = Array.isArray(jobs) ? jobs : [];
  const selectStmt = db.prepare("SELECT first_seen_at, last_seen_at FROM seen_jobs WHERE job_id = ?");
  const insertStmt = db.prepare(`
    INSERT INTO seen_jobs (job_id, first_seen_at, last_seen_at, company, job_name)
    VALUES (?, ?, ?, ?, ?)
  `);
  const updateStmt = db.prepare(`
    UPDATE seen_jobs
    SET last_seen_at = MAX(last_seen_at, ?),
        company = COALESCE(NULLIF(?, ''), company),
        job_name = COALESCE(NULLIF(?, ''), job_name)
    WHERE job_id = ?
  `);

  // 1. 批前快照：先只读检查所有唯一 job_id 在本次查询前是否已存在，避免同页重复 ID 互相污染判定
  const preSeen = new Map();
  const uniqueJobs = new Map();
  for (const job of list) {
    const jobId = String(job?.job_id || "").trim();
    if (!jobId || uniqueJobs.has(jobId)) continue;
    uniqueJobs.set(jobId, {
      company: String(job?.company || ""),
      jobName: String(job?.job_name || ""),
    });
    const existing = selectStmt.get(jobId);
    if (existing) {
      preSeen.set(jobId, Number(existing.first_seen_at));
    }
  }

  // 2. 基于批前快照统一标记当页全部条目
  const annotatedJobs = list.map((job) => {
    const jobId = String(job?.job_id || "").trim();
    if (!jobId) {
      return { ...job, is_new: true };
    }
    if (!preSeen.has(jobId)) {
      return { ...job, is_new: true };
    }
    if (isCacheHit && Number.isFinite(cacheCreatedAtMs)) {
      return { ...job, is_new: preSeen.get(jobId) >= cacheCreatedAtMs };
    }
    return { ...job, is_new: false };
  });

  // 3. 按唯一 job_id 落盘 seen_jobs
  const refTs = isCacheHit && Number.isFinite(cacheCreatedAtMs) ? cacheCreatedAtMs : nowMs;
  for (const [jobId, meta] of uniqueJobs.entries()) {
    if (!preSeen.has(jobId)) {
      insertStmt.run(jobId, refTs, refTs, meta.company, meta.jobName);
    } else if (!isCacheHit) {
      updateStmt.run(nowMs, meta.company, meta.jobName, jobId);
    }
  }

  const total = annotatedJobs.length;
  const newCount = annotatedJobs.filter((j) => j.is_new).length;
  const seenCount = total - newCount;
  const seenRatio = total > 0 ? Number((seenCount / total).toFixed(4)) : 0;

  return {
    jobs: annotatedJobs,
    dedup_summary: {
      total,
      new_count: newCount,
      seen_count: seenCount,
      seen_ratio: seenRatio,
    },
  };
}

export function commitSearchBatch(db, { cacheKey, rawPayload, ttlHours = DEFAULT_CACHE_TTL_HOURS, nowMs = Date.now() }) {
  return runInImmediateTransaction(db, () => {
    const { jobs, dedup_summary } = markAndSummarizeSeenJobs(db, rawPayload?.jobs || [], {
      nowMs,
      isCacheHit: false,
    });
    const annotatedPayload = {
      ...rawPayload,
      jobs,
      dedup_summary,
    };
    setCache(db, cacheKey, "search", annotatedPayload, ttlHours, nowMs);
    return annotatedPayload;
  });
}

export function buildSearchParamsSnapshot(args, params) {
  return {
    query: params.query,
    city: String(args.city || "").trim(),
    city_code: params.city,
    salary: String(args.salary || "").trim(),
    experience: String(args.experience || "").trim(),
    education: String(args.education || "").trim(),
    scale: String(args.scale || "").trim(),
    stage: String(args.stage || "").trim(),
    job_type: String(args.jobType || "").trim(),
    page: params.page,
  };
}

export function openStore(cacheDbPath) {
  ensureDir(path.dirname(cacheDbPath));
  const db = new DatabaseSync(cacheDbPath);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS cache (
      cache_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS request_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      endpoint TEXT NOT NULL,
      requested_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS seen_jobs (
      job_id TEXT PRIMARY KEY,
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      company TEXT,
      job_name TEXT
    );
  `);
  backfillSeenJobsFromCache(db);
  return db;
}

export function makeCacheKey(kind, params) {
  const canonical = JSON.stringify(params, Object.keys(params).sort());
  const hash = crypto.createHash("sha256").update(`${kind}:${canonical}`).digest("hex").slice(0, 24);
  return `${kind}:${hash}`;
}

export function getCache(db, key, nowMs = Date.now()) {
  const row = db.prepare("SELECT payload, created_at, expires_at FROM cache WHERE cache_key = ?").get(key);
  if (!row) return null;
  if (row.expires_at <= nowMs) {
    db.prepare("DELETE FROM cache WHERE cache_key = ?").run(key);
    return null;
  }
  return {
    data: JSON.parse(row.payload),
    created_at: new Date(row.created_at).toISOString(),
    expires_at: new Date(row.expires_at).toISOString(),
  };
}

export function setCache(db, key, kind, data, ttlHours = DEFAULT_CACHE_TTL_HOURS, nowMs = Date.now()) {
  const expiresAt = nowMs + Math.max(1, Number(ttlHours)) * 3600 * 1000;
  db.prepare(`
    INSERT INTO cache (cache_key, kind, payload, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(cache_key) DO UPDATE SET
      kind = excluded.kind,
      payload = excluded.payload,
      created_at = excluded.created_at,
      expires_at = excluded.expires_at
  `).run(key, kind, JSON.stringify(data), nowMs, expiresAt);
}

export function recordOnlineRequest(db, endpoint, nowMs = Date.now()) {
  db.prepare("INSERT INTO request_log (endpoint, requested_at) VALUES (?, ?)").run(endpoint, nowMs);
}

export function checkRateLimit(db, nowMs = Date.now(), endpoint = "") {
  const windowMs = WINDOW_MINUTES * 60 * 1000;
  const windowStart = nowMs - windowMs;
  const isBusinessQuery = endpoint !== "doctor";
  // doctor 登录探测不挤占 search/detail 15 分钟 5 次业务预算，单独限 15 分钟 10 次防死循环
  const countSql = isBusinessQuery
    ? "SELECT COUNT(*) AS cnt, MIN(requested_at) AS oldest_at FROM request_log WHERE requested_at >= ? AND endpoint != 'doctor'"
    : "SELECT COUNT(*) AS cnt, MIN(requested_at) AS oldest_at FROM request_log WHERE requested_at >= ?";
  const cap = isBusinessQuery ? MAX_REQUESTS_PER_WINDOW : MAX_REQUESTS_PER_WINDOW * 2;
  const countRow = db.prepare(countSql).get(windowStart);
  const recentCount = Number(countRow?.cnt || 0);
  if (recentCount >= cap) {
    const oldestAt = Number(countRow?.oldest_at || nowMs);
    const waitSec = Math.max(1, Math.ceil((oldestAt + windowMs - nowMs) / 1000));
    return {
      allowed: false,
      recent_count: recentCount,
      wait_seconds: waitSec,
      reason: `过去 ${WINDOW_MINUTES} 分钟内已发起 ${recentCount} 次线上请求（上限 ${cap} 次），约 ${waitSec} 秒后释放最早配额`,
    };
  }
  const lastSql = isBusinessQuery
    ? "SELECT requested_at FROM request_log WHERE endpoint != 'doctor' ORDER BY requested_at DESC LIMIT 1"
    : "SELECT requested_at FROM request_log ORDER BY requested_at DESC LIMIT 1";
  const lastRow = db.prepare(lastSql).get();
  if (lastRow) {
    const elapsedSec = (nowMs - Number(lastRow.requested_at)) / 1000;
    const minWait = isBusinessQuery ? MIN_INTERVAL_SECONDS : 5;
    if (elapsedSec < minWait) {
      return {
        allowed: false,
        recent_count: recentCount,
        wait_seconds: Math.ceil(minWait - elapsedSec),
        reason: `距上次请求仅 ${Math.floor(elapsedSec)} 秒（最小间隔 ${minWait} 秒），请至少等待 ${Math.ceil(minWait - elapsedSec)} 秒`,
      };
    }
  }
  return {
    allowed: true,
    recent_count: recentCount,
    wait_seconds: 0,
    recommended_jitter_seconds: MIN_INTERVAL_SECONDS + Math.floor(Math.random() * (MAX_INTERVAL_SECONDS - MIN_INTERVAL_SECONDS + 1)),
  };
}

// ── 浏览器探测与精准启停 ────────────────────────────────────────────
function detectBrowserExecutable() {
  const platform = process.platform;
  const candidates = [];
  if (platform === "win32") {
    const pf = process.env.PROGRAMFILES || "C:\\Program Files";
    const pf86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const local = process.env.LOCALAPPDATA || "";
    candidates.push(
      path.join(pf, "Google\\Chrome\\Application\\chrome.exe"),
      path.join(pf86, "Google\\Chrome\\Application\\chrome.exe"),
      local ? path.join(local, "Google\\Chrome\\Application\\chrome.exe") : "",
      path.join(pf, "Microsoft\\Edge\\Application\\msedge.exe"),
      path.join(pf86, "Microsoft\\Edge\\Application\\msedge.exe"),
    );
  } else if (platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  } else {
    for (const bin of ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"]) {
      try {
        const out = execFileSync("which", [bin], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        if (out) candidates.push(out);
      } catch {
        // ignore
      }
    }
  }
  for (const exe of candidates) {
    if (exe && fs.existsSync(exe)) return exe;
  }
  return null;
}

function httpGetJson(url, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        if (res.statusCode && res.statusCode >= 400) {
          return reject(new Error(`HTTP ${res.statusCode}: ${url}`));
        }
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(new Error(`JSON 解析失败 (${url}): ${err.message}`));
        }
      });
    });
    req.on("timeout", () => { req.destroy(new Error(`请求超时: ${url}`)); });
    req.on("error", reject);
  });
}

function httpRequestJson(url, method = "PUT", timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: `${u.pathname}${u.search}`,
      method,
      timeout: timeoutMs,
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(`HTTP ${res.statusCode} (${method} ${url}): ${body.slice(0, 120)}`));
        }
        try { resolve(JSON.parse(body)); } catch (err) { reject(err); }
      });
    });
    req.on("timeout", () => { req.destroy(new Error(`请求超时: ${url}`)); });
    req.on("error", reject);
    req.end();
  });
}

async function getCdpVersion(port) {
  try {
    return await httpGetJson(`http://127.0.0.1:${port}/json/version`, 2000);
  } catch {
    return null;
  }
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function tryAcquireRateLimit(db, endpoint, nowMs = Date.now()) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const check = checkRateLimit(db, nowMs, endpoint);
    if (!check.allowed) {
      db.exec("ROLLBACK");
      return check;
    }
    recordOnlineRequest(db, endpoint, nowMs);
    db.exec("COMMIT");
    return check;
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    throw err;
  }
}

function normalizeDirForCompare(dirPath) {
  const resolved = path.resolve(dirPath).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function extractUserDataDirFromCommandLine(commandLine) {
  if (!commandLine || typeof commandLine !== "string") return "";
  const m = commandLine.match(/--user-data-dir=(?:"([^"]+)"|(\S+))/i);
  return m ? (m[1] || m[2] || "").trim() : "";
}

export function matchesProfileDirExact(commandLine, profileDir) {
  const extracted = extractUserDataDirFromCommandLine(commandLine);
  if (!extracted) return false;
  return normalizeDirForCompare(extracted) === normalizeDirForCompare(profileDir);
}

export function buildProfileStopMatchPlan(profileDir) {
  const normalizedDir = path.resolve(profileDir);
  if (!normalizedDir || normalizedDir.length < 10) {
    throw new Error(`安全拒绝：profile 完整路径过短 ("${normalizedDir}")，避免误杀其他浏览器进程`);
  }
  const escapedRegex = normalizedDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return {
    normalizedDir,
    winBoundaryRegex: `--user-data-dir=(?:"${escapedRegex}"|${escapedRegex}(?:\\s|$))`,
    unixPattern: `(chrome|chromium|msedge|Google Chrome).*--user-data-dir=("${escapedRegex}"|${escapedRegex}([[:space:]]|$))`,
  };
}

function getPortOwnerPidAndCmd(port) {
  if (process.platform === "win32") {
    const ps = [
      `$conn = Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1;`,
      "if (-not $conn) { Write-Output '{\"pid\":0,\"cmd\":\"\"}'; exit 0 }",
      "$p = Get-CimInstance Win32_Process -Filter \"ProcessId = $($conn.OwningProcess)\";",
      "@{ pid = [int]$conn.OwningProcess; cmd = [string]($p.CommandLine) } | ConvertTo-Json -Compress",
    ].join(" ");
    try {
      const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      const parsed = JSON.parse(out || "{}");
      return { pid: Number(parsed.pid || 0), cmd: String(parsed.cmd || "") };
    } catch {
      return { pid: 0, cmd: "" };
    }
  }
  try {
    const pidOut = execFileSync("lsof", ["-iTCP:" + Number(port), "-sTCP:LISTEN", "-t"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim().split(/\s+/)[0];
    const pid = Number(pidOut || 0);
    if (!pid) return { pid: 0, cmd: "" };
    const cmd = execFileSync("ps", ["-p", String(pid), "-o", "args="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return { pid, cmd };
  } catch {
    return { pid: 0, cmd: "" };
  }
}

function listExactMatchingBrowserPids(profileDir) {
  const { normalizedDir } = buildProfileStopMatchPlan(profileDir);
  const targetNorm = normalizeDirForCompare(normalizedDir);
  if (process.platform === "win32") {
    const ps = [
      "$procs = Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(chrome|msedge|chromium)\\.exe$' -and $_.CommandLine -like '*--user-data-dir=*' };",
      "$rows = @($procs | ForEach-Object { @{ pid = [int]$_.ProcessId; cmd = [string]$_.CommandLine } });",
      "ConvertTo-Json -InputObject $rows -Compress",
    ].join(" ");
    try {
      const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      const rows = JSON.parse(out || "[]");
      return rows.filter((r) => matchesProfileDirExact(r.cmd, targetNorm)).map((r) => Number(r.pid)).filter(Boolean);
    } catch {
      return [];
    }
  }
  try {
    const out = execFileSync("ps", ["-eo", "pid=,args="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const pids = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+(.+)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      const cmd = m[2];
      if (!/(chrome|chromium|msedge|Google Chrome)/i.test(cmd)) continue;
      if (matchesProfileDirExact(cmd, targetNorm)) pids.push(pid);
    }
    return pids;
  } catch {
    return [];
  }
}

function verifyCdpPortBelongsToProfile(port, profileDir) {
  const owner = getPortOwnerPidAndCmd(port);
  if (!owner.pid || !owner.cmd) return false;
  return matchesProfileDirExact(owner.cmd, profileDir);
}

async function browserEnsure(profileDir, port = DEFAULT_PORT, url = DEFAULT_ENTRY_URL) {
  const existing = await getCdpVersion(port);
  if (existing) {
    const owned = verifyCdpPortBelongsToProfile(port, profileDir);
    if (!owned) {
      throw new Error(
        `安全拒绝：端口 ${port} 已被其他浏览器实例占用（实际监听者 --user-data-dir 未精确匹配 ${path.resolve(profileDir)}）。请先关闭占用端口的其他调试浏览器或换用 --port。`,
      );
    }
    return { started: false, already_running: true, port, browser: existing.Browser || "", profile_dir: path.resolve(profileDir) };
  }
  const exe = detectBrowserExecutable();
  if (!exe) {
    throw new Error("未检测到 Chrome 或 Edge 浏览器可执行文件，请先安装 Chrome/Edge");
  }
  ensureDir(profileDir);
  const child = spawn(
    exe,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${path.resolve(profileDir)}`,
      "--no-first-run",
      "--no-default-browser-check",
      url,
    ],
    {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    },
  );
  child.unref();

  for (let i = 0; i < 30; i += 1) {
    await sleep(500);
    const ver = await getCdpVersion(port);
    if (ver) {
      if (!verifyCdpPortBelongsToProfile(port, profileDir)) {
        throw new Error(`安全拒绝：启动后端口 ${port} 监听者 --user-data-dir 与 ${path.resolve(profileDir)} 不匹配`);
      }
      return { started: true, already_running: false, pid: child.pid, port, browser: ver.Browser || "", profile_dir: path.resolve(profileDir) };
    }
  }
  throw new Error(`启动小号浏览器后 15 秒内未检测到 127.0.0.1:${port} CDP 端口就绪`);
}

async function browserStop(profileDir, port = DEFAULT_PORT) {
  const { normalizedDir } = buildProfileStopMatchPlan(profileDir);
  const wasPortOpen = Boolean(await getCdpVersion(port));
  // 优先走 CDP Browser.close 优雅关闭整个独立小号实例，再按 user-data-dir 兜底清残余进程
  let gracefulClosed = false;
  if (wasPortOpen) {
    try {
      const ver = await getCdpVersion(port);
      if (ver?.webSocketDebuggerUrl && verifyCdpPortBelongsToProfile(port, normalizedDir)) {
        await new Promise((resolve) => {
          const ws = new WebSocket(ver.webSocketDebuggerUrl);
          const t = setTimeout(() => { try { ws.close(); } catch {} resolve(); }, 1500);
          ws.addEventListener("open", () => {
            ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
            gracefulClosed = true;
            setTimeout(() => { clearTimeout(t); try { ws.close(); } catch {} resolve(); }, 400);
          });
          ws.addEventListener("error", () => { clearTimeout(t); resolve(); });
        });
      }
    } catch { /* fallback to process kill */ }
  }
  const pids = listExactMatchingBrowserPids(normalizedDir);
  let killed = 0;
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
      killed += 1;
    } catch {
      // ignore already exited
    }
  }
  let remaining = pids.length;
  for (let i = 0; i < 5; i += 1) {
    await sleep(300);
    remaining = listExactMatchingBrowserPids(normalizedDir).length;
    if (remaining === 0 && !(await getCdpVersion(port))) break;
  }
  const portClosed = !(await getCdpVersion(port));
  return {
    stopped: remaining === 0 && portClosed,
    port,
    port_closed: portClosed,
    graceful_closed: gracefulClosed,
    already_exited: !wasPortOpen && pids.length === 0,
    profile_dir: normalizedDir,
    killed_processes: killed,
    remaining_processes: remaining,
  };
}

// ── 原生 CDP WebSocket 客户端 ───────────────────────────────────────
async function getOrCreateZhipinTarget(port = DEFAULT_PORT) {
  const list = await httpGetJson(`http://127.0.0.1:${port}/json/list`, 4000);
  const pages = Array.isArray(list) ? list.filter((t) => t.type === "page" && t.webSocketDebuggerUrl) : [];
  let target = pages.find((t) => typeof t.url === "string" && t.url.includes("zhipin.com"));
  if (!target) {
    const newUrl = `http://127.0.0.1:${port}/json/new?${encodeURIComponent(DEFAULT_ENTRY_URL)}`;
    try {
      target = await httpRequestJson(newUrl, "PUT", 6000);
    } catch (err) {
      // 仅在 HTTP 404/405 时才回退 GET，超时等异常绝不重发
      if (/HTTP (404|405)\b/.test(String(err?.message || ""))) {
        target = await httpRequestJson(newUrl, "GET", 6000);
      } else {
        throw err;
      }
    }
    await sleep(2500);
  }
  if (!target || !target.webSocketDebuggerUrl) {
    throw new Error("未找到可用的 zhipin.com 页面调试目标（webSocketDebuggerUrl）");
  }
  return target;
}

function cdpEvaluate(wsUrl, expression, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const id = 1;
    let settled = false;

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve(val);
    };

    const timer = setTimeout(() => {
      finish(new Error(`CDP Runtime.evaluate 超时 (${timeoutMs}ms)`));
    }, timeoutMs);

    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({
        id,
        method: "Runtime.evaluate",
        params: {
          expression,
          awaitPromise: true,
          returnByValue: true,
        },
      }));
    });

    ws.addEventListener("message", (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg.id !== id) return;
      if (msg.error) {
        return finish(new Error(`CDP 错误: ${JSON.stringify(msg.error)}`));
      }
      if (msg.result?.exceptionDetails) {
        return finish(new Error(`页面脚本异常: ${msg.result.exceptionDetails.text || "unknown"}`));
      }
      finish(null, msg.result?.result?.value);
    });

    ws.addEventListener("error", (err) => {
      finish(new Error(`CDP WebSocket 连接失败: ${err?.message || "unknown error"}`));
    });

    ws.addEventListener("close", (event) => {
      if (!settled) {
        finish(new Error(`CDP WebSocket 提前关闭 (code=${event?.code ?? "unknown"})`));
      }
    });
  });
}

function assertZhipinTargetUrl(urlStr) {
  const u = new URL(urlStr);
  if (!/^([a-z0-9-]+\.)*zhipin\.com$/i.test(u.hostname)) {
    throw new Error(`安全拒绝：请求目标域名不属于 zhipin.com (${u.hostname})`);
  }
}

async function inPageFetchJson(wsUrl, { url, method = "GET", formBody = null }) {
  assertZhipinTargetUrl(url);
  const fetchOpts = {
    method,
    credentials: "include",
    headers: {
      Accept: "application/json, text/plain, */*",
      "X-Requested-With": "XMLHttpRequest",
    },
  };
  if (formBody !== null) {
    fetchOpts.headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8";
    fetchOpts.body = formBody;
  }

  const expr = `(async () => {
    const isVerifyRe = new RegExp(${JSON.stringify(VERIFY_URL_RE.source)}, "i");
    const pageUrlBefore = location.href;
    if (isVerifyRe.test(pageUrlBefore)) {
      return { pageUrl: pageUrlBefore, pageUrlAfter: pageUrlBefore, status: 0, ok: false, verifyPage: true, leftZhipinDomain: false, json: null, rawJsonMissing: false };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    let resp, text;
    try {
      resp = await fetch(${JSON.stringify(url)}, { ...${JSON.stringify(fetchOpts)}, signal: controller.signal });
      text = await resp.text();
    } finally {
      clearTimeout(timer);
    }
    const pageUrlAfter = location.href;
    const leftZhipinDomain = !/^https?:\\/\\/([^/]*\\.)?zhipin\\.com(\\/|$)/i.test(pageUrlAfter);
    const verifyPage = isVerifyRe.test(pageUrlAfter);
    let json = null;
    try { json = JSON.parse(text); } catch (e) { json = null; }
    return {
      pageUrl: pageUrlBefore,
      pageUrlAfter,
      finalUrl: resp.url || pageUrlAfter,
      status: resp.status,
      ok: resp.ok,
      verifyPage,
      leftZhipinDomain,
      json,
      rawJsonMissing: json === null,
      rawSnippet: json ? "" : text.slice(0, 200)
    };
  })()`;

  return await cdpEvaluate(wsUrl, expr, 20000);
}

// ── 业务子命令 ──────────────────────────────────────────────────────
function normalizeJobItem(raw) {
  const jobId = typeof raw.encryptJobId === "string" ? raw.encryptJobId : "";
  return {
    job_id: jobId,
    security_id: typeof raw.securityId === "string" ? raw.securityId : "",
    lid: typeof raw.lid === "string" ? raw.lid : "",
    job_name: raw.jobName || "",
    company: raw.brandName || "",
    salary: raw.salaryDesc || "",
    city: raw.cityName || "",
    district: raw.areaDistrict || "",
    experience: raw.jobExperience || "",
    education: raw.jobDegree || "",
    boss_name: raw.bossName || "",
    boss_title: raw.bossTitle || "",
    skills: Array.isArray(raw.skills) ? raw.skills : [],
    welfare: Array.isArray(raw.welfareList) ? raw.welfareList : [],
    url: jobId ? `${DEFAULT_BASE_URL}/job_detail/${jobId}.html` : "",
  };
}

export function normalizeJobDetail(zpData, fallbackJobId = "") {
  const jobInfo = zpData?.jobInfo || {};
  const bossInfo = zpData?.bossInfo || {};
  const brandInfo = zpData?.brandComInfo || {};
  const jobId = jobInfo.encryptId || jobInfo.encryptJobId || fallbackJobId || "";
  const rawStatus = jobInfo.jobStatus ?? jobInfo.status ?? zpData?.jobStatus ?? null;
  const statusDesc = String(jobInfo.jobStatusDesc || jobInfo.statusName || zpData?.jobStatusDesc || "").trim();
  const strippedStatusDesc = statusDesc.replace(
    /(?:尚未|暂未|还未|未曾|并未|没有|未|不|即将|将要|拟|准备|快要)(?:关闭|停招|下线|失效|停止招聘)/g,
    "",
  );
  const explicitClosedText = /(?:职位已关闭|已关闭|已停招|已下线|已失效|停止招聘|招聘已结束|已结束招聘)/.test(strippedStatusDesc);
  const isClosed =
    rawStatus === 1 ||
    rawStatus === 2 ||
    rawStatus === 3 ||
    explicitClosedText;
  return {
    job_id: jobId,
    job_name: jobInfo.jobName || "",
    company: brandInfo.brandName || jobInfo.brandName || "",
    salary: jobInfo.salaryDesc || "",
    city: jobInfo.locationName || jobInfo.cityName || "",
    address: jobInfo.address || "",
    experience: jobInfo.experienceName || jobInfo.jobExperience || "",
    education: jobInfo.degreeName || jobInfo.jobDegree || "",
    job_status: rawStatus,
    job_status_desc: isClosed ? "职位已关闭" : "待核实",
    is_closed: isClosed,
    post_description: jobInfo.postDescription || "",
    skills: Array.isArray(jobInfo.showSkills) ? jobInfo.showSkills : [],
    boss_name: bossInfo.name || "",
    boss_title: bossInfo.title || "",
    boss_active: bossInfo.activeTimeDesc || "",
    url: jobId ? `${DEFAULT_BASE_URL}/job_detail/${jobId}.html` : "",
  };
}

function assertNotLocked(paths) {
  const lock = readRiskLock(paths.riskLockPath);
  if (lock) {
    const err = new Error(`检测到风控锁已激活（${paths.riskLockPath}）：${lock.reason || "未知原因"}。请先人工检查小号浏览器页面确认安全后，再运行 unlock 命令解锁。`);
    err.exitCode = 2;
    err.lock = lock;
    throw err;
  }
  const guard = readAccountGuard(paths.accountGuardPath);
  if (guard && guard.status === "corrupted") {
    const err = new Error(`ACCOUNT_GUARD_CORRUPTED: ${guard.reason}`);
    err.exitCode = 3;
    throw err;
  }
  if (guard && (guard.status === "pending_confirm" || guard.status === "pending_first_confirm")) {
    const code = guard.status === "pending_first_confirm" ? "ACCOUNT_FIRST_CONFIRM_REQUIRED" : "ACCOUNT_CHANGED_GUARD";
    const err = new Error(`${code}: 检测到待人工确认的账号绑定（${guard.detected_masked_display || "未知"}）！${MAIN_ACCOUNT_SCAN_WARNING} 请核实后运行 confirm-account。`);
    err.exitCode = 3;
    throw err;
  }
}

export function checkBannedSearchQuery(query, { profilePath = "", ledgerPath = "", today = "" } = {}) {
  const q = String(query || "").trim();
  if (!q || (!profilePath && !ledgerPath)) return { banned: false, term: "" };
  const profileText = profilePath && fs.existsSync(path.resolve(profilePath))
    ? fs.readFileSync(path.resolve(profilePath), "utf8")
    : "";
  const ledgerText = ledgerPath && fs.existsSync(path.resolve(ledgerPath))
    ? fs.readFileSync(path.resolve(ledgerPath), "utf8")
    : "";
  const terms = extractBannedTermsFromProfileAndLedger(profileText, ledgerText, today);
  const qLower = q.toLowerCase();
  for (const term of terms) {
    if (qLower === term.toLowerCase()) {
      return { banned: true, term };
    }
  }
  return { banned: false, term: "" };
}

async function verifyLiveAccountInSession(wsUrl, paths) {
  const res = await inPageFetchJson(wsUrl, {
    url: `${DEFAULT_BASE_URL}/wapi/zpuser/wap/getUserInfo.json`,
    method: "GET",
  });
  const riskReason = isRiskResponse({
    httpStatus: res.status,
    code: res.json?.code,
    pageUrl: res.verifyPage ? (res.pageUrlAfter || res.pageUrl) : (res.pageUrlAfter || res.finalUrl),
    rawJsonMissing: res.rawJsonMissing,
    leftZhipinDomain: res.leftZhipinDomain,
  });
  if (riskReason) {
    writeRiskLock(paths.riskLockPath, { reason: riskReason, http_status: res.status, code: res.json?.code ?? null, endpoint: "precheck_userInfo" });
    return { ok: false, locked: true, reason: riskReason };
  }
  if (res.json?.code !== 0) {
    return { ok: false, message: "实时复核未登录或接口非 0，已拒绝发出线上检索/详情请求" };
  }
  const guardRes = checkOrRecordAccountGuard(paths.accountGuardPath, res.json?.zpData || {});
  if (!guardRes.ok) {
    return { ok: false, guard_code: guardRes.code, message: guardRes.message, account_guard: guardRes };
  }
  return { ok: true, account_guard: guardRes };
}

async function cmdDoctor(args, paths) {
  const lock = readRiskLock(paths.riskLockPath);
  if (lock) {
    return {
      ok: false,
      locked: true,
      risk_lock: lock,
      paths: { state_dir: paths.stateDir, profile_dir: paths.profileDir, reused_legacy_profile: paths.reusedLegacyProfile },
      message: "风控锁激活中，拒绝发起任何探测请求；请人工确认浏览器页面正常后运行 unlock。",
    };
  }

  let browserStatus;
  if (args.noAutoStart) {
    const ver = await getCdpVersion(args.port);
    if (!ver) {
      return { ok: false, cdp_ready: false, port: args.port, message: "9222 调试端口未启动（已指定 --no-auto-start）" };
    }
    if (!verifyCdpPortBelongsToProfile(args.port, paths.profileDir)) {
      return {
        ok: false,
        cdp_ready: false,
        port: args.port,
        message: `安全拒绝：端口 ${args.port} 已被其他浏览器实例占用（--user-data-dir 未精确匹配 ${paths.profileDir}）`,
      };
    }
    browserStatus = { started: false, already_running: true, port: args.port, browser: ver.Browser || "", profile_dir: paths.profileDir };
  } else {
    browserStatus = await browserEnsure(paths.profileDir, args.port);
  }

  let result;
  let triggeredRiskLock = false;
  try {
    const target = await getOrCreateZhipinTarget(args.port);
    const pageUrl = target.url || "";
    const verifyHit = isRiskResponse({ pageUrl });
    if (verifyHit) {
      triggeredRiskLock = true;
      writeRiskLock(paths.riskLockPath, { reason: verifyHit, page_url: pageUrl, endpoint: "doctor" });
      return { ok: false, locked: true, cdp_ready: true, logged_in: false, reason: verifyHit, browser: browserStatus };
    }

    const db = openStore(paths.cacheDbPath);
    try {
      const rate = tryAcquireRateLimit(db, "doctor");
      if (!rate.allowed) {
        return { ok: false, rate_limited: true, wait_seconds: rate.wait_seconds, message: rate.reason };
      }
    } finally {
      db.close();
    }

    const res = await inPageFetchJson(target.webSocketDebuggerUrl, {
      url: `${DEFAULT_BASE_URL}/wapi/zpuser/wap/getUserInfo.json`,
      method: "GET",
    });

    const riskReason = isRiskResponse({
      httpStatus: res.status,
      code: res.json?.code,
      pageUrl: res.verifyPage ? (res.pageUrlAfter || res.pageUrl) : (res.pageUrlAfter || res.finalUrl),
      rawJsonMissing: res.rawJsonMissing,
      leftZhipinDomain: res.leftZhipinDomain,
    });
    if (riskReason) {
      triggeredRiskLock = true;
      writeRiskLock(paths.riskLockPath, { reason: riskReason, http_status: res.status, code: res.json?.code ?? null, endpoint: "doctor" });
      return { ok: false, locked: true, cdp_ready: true, logged_in: false, reason: riskReason, browser: browserStatus };
    }

    const code = res.json?.code;
    const zpData = res.json?.zpData || {};
    const loggedIn = code === 0 && Boolean(zpData.userId || zpData.encryptUserId || zpData.showName || zpData.name);
    const onLoginPage = LOGIN_URL_RE.test(res.pageUrlAfter || res.pageUrl || "");
    const sessionAgeMinutes = getSessionAgeMinutes(paths.sessionMetaPath, Boolean(browserStatus?.started));
    const stokenRefreshRecommended = sessionAgeMinutes >= STOKEN_REFRESH_THRESHOLD_MINUTES;

    let guardResult = { ok: true, status: "skipped_not_logged_in" };
    if (loggedIn && !onLoginPage) {
      guardResult = checkOrRecordAccountGuard(paths.accountGuardPath, zpData);
      if (!guardResult.ok) {
        triggeredRiskLock = true; // 账号异常变化时严禁自动关窗，便于用户人工核实
        return {
          ok: false,
          locked: false,
          guard_code: guardResult.code,
          cdp_ready: true,
          logged_in: true,
          on_login_page: false,
          account_guard: guardResult,
          session_age_minutes: sessionAgeMinutes,
          stoken_refresh_recommended: stokenRefreshRecommended,
          message: guardResult.message,
          browser: browserStatus,
        };
      }
    }

    result = {
      ok: loggedIn && !onLoginPage && code === 0,
      locked: false,
      cdp_ready: true,
      logged_in: loggedIn,
      on_login_page: onLoginPage,
      user_display: loggedIn ? (guardResult.masked_display || computeAccountFingerprint(zpData)?.masked_display || "已登录小号") : null,
      account_guard: guardResult,
      session_age_minutes: sessionAgeMinutes,
      stoken_refresh_recommended: stokenRefreshRecommended,
      api_code: code ?? null,
      http_status: res.status,
      message: loggedIn && !onLoginPage
        ? (stokenRefreshRecommended
          ? `小号登录态正常，但当前会话已存活 ${sessionAgeMinutes} 分钟（≥${STOKEN_REFRESH_THRESHOLD_MINUTES} 分钟），建议执行 browser reload 刷新干净标签页拿新 __zp_stoken__。`
          : "小号登录态正常，账号指纹校验通过，无风控锁。")
        : `小号未登录或停在登录页。${MAIN_ACCOUNT_SCAN_WARNING}`,
      browser: browserStatus,
      paths: {
        state_dir: paths.stateDir,
        profile_dir: paths.profileDir,
        reused_legacy_profile: paths.reusedLegacyProfile,
        cache_db: paths.cacheDbPath,
      },
    };
  } finally {
    if (args.stopAfter && !triggeredRiskLock) {
      await browserStop(paths.profileDir, args.port);
    }
  }
  return result;
}

async function cmdSearch(args, paths) {
  assertNotLocked(paths);
  if (!args.query && !args.city) {
    throw new Error("search 至少需要提供 --query 或 --city 之一");
  }

  // 程序化消费画像/台账中的“已证伪停用词”，省下宝贵配额
  if (!args.forceRetest && (args.profile || args.ledger)) {
    const ban = checkBannedSearchQuery(args.query, { profilePath: args.profile, ledgerPath: args.ledger });
    if (ban.banned) {
      return {
        ok: false,
        banned_term: ban.term,
        message: `已拦截：检索词「${args.query}」命中有效期内已证伪停用词「${ban.term}」。为节省小号 stoken 配额已跳过线上请求；如确需强测请显式加 --force-retest。`,
      };
    }
  }

  // 物理拒绝任何危险参数（双重防线）
  const params = {
    page: Math.max(1, Number(args.page || 1)),
    pageSize: Math.min(30, Math.max(1, Number(args.pageSize || 15))),
    city: resolveDictCode("city", args.city),
    query: String(args.query || "").trim(),
    expectInfo: "",
    multiSubway: "",
    multiBusinessDistrict: "",
    position: "",
    jobType: resolveDictCode("job_type", args.jobType),
    salary: resolveDictCode("salary", args.salary),
    experience: resolveDictCode("experience", args.experience),
    degree: resolveDictCode("education", args.education),
    industry: resolveDictCode("industry", args.industry),
    scale: resolveDictCode("scale", args.scale),
    stage: resolveDictCode("stage", args.stage),
    scene: "1",
    encryptExpectId: "",
  };

  const db = openStore(paths.cacheDbPath);
  try {
    const cacheKey = makeCacheKey("search", params);
    const paramsSnapshot = buildSearchParamsSnapshot(args, params);
    if (!args.noCache) {
      const hit = getCache(db, cacheKey);
      if (hit) {
        const cachedJobs = Array.isArray(hit.data?.jobs) ? hit.data.jobs : [];
        const hasPersistedAnnotation =
          Boolean(hit.data?.dedup_summary) &&
          cachedJobs.every((j) => typeof j?.is_new === "boolean");
        let jobs = cachedJobs;
        let dedup_summary = hit.data?.dedup_summary;
        if (!hasPersistedAnnotation) {
          const cacheCreatedAtMs = Date.parse(hit.created_at);
          const marked = markAndSummarizeSeenJobs(db, cachedJobs, {
            isCacheHit: true,
            cacheCreatedAtMs: Number.isFinite(cacheCreatedAtMs) ? cacheCreatedAtMs : null,
          });
          jobs = marked.jobs;
          dedup_summary = marked.dedup_summary;
        }
        return {
          ok: true,
          cached: true,
          cached_at: hit.created_at,
          expires_at: hit.expires_at,
          ...hit.data,
          jobs,
          dedup_summary,
          params_snapshot: paramsSnapshot,
        };
      }
    }

    const rate = tryAcquireRateLimit(db, "search");
    if (!rate.allowed) {
      return { ok: false, rate_limited: true, wait_seconds: rate.wait_seconds, message: rate.reason };
    }

    const searchBrowser = await browserEnsure(paths.profileDir, args.port);
    syncSessionMetaOnBrowserStart(paths.sessionMetaPath, searchBrowser);
    const target = await getOrCreateZhipinTarget(args.port);

    // 联网前同 CDP 会话实时复核账号指纹，防止 doctor 跑完后被换号
    const liveCheck = await verifyLiveAccountInSession(target.webSocketDebuggerUrl, paths);
    if (!liveCheck.ok) {
      return liveCheck;
    }

    const formBody = new URLSearchParams(params).toString();

    const res = await inPageFetchJson(target.webSocketDebuggerUrl, {
      url: `${DEFAULT_BASE_URL}/wapi/zpgeek/search/joblist.json`,
      method: "POST",
      formBody,
    });

    const riskReason = isRiskResponse({
      httpStatus: res.status,
      code: res.json?.code,
      pageUrl: res.verifyPage ? (res.pageUrlAfter || res.pageUrl) : (res.pageUrlAfter || res.finalUrl),
      rawJsonMissing: res.rawJsonMissing,
      leftZhipinDomain: res.leftZhipinDomain,
    });
    if (riskReason) {
      writeRiskLock(paths.riskLockPath, { reason: riskReason, http_status: res.status, code: res.json?.code ?? null, endpoint: "search" });
      return { ok: false, locked: true, reason: riskReason, message: "已触发风控锁并保留浏览器窗口，零重试退出。" };
    }

    if (res.json?.code !== 0) {
      return { ok: false, http_status: res.status, api_code: res.json?.code ?? null, message: res.json?.message || res.rawSnippet || "搜索接口返回非 0" };
    }

    const jobList = Array.isArray(res.json?.zpData?.jobList) ? res.json.zpData.jobList : [];
    const nowMs = Date.now();
    const rawPayload = {
      query: params.query,
      city_code: params.city,
      page: params.page,
      has_more: Boolean(res.json?.zpData?.hasMore),
      count: jobList.length,
      jobs: jobList.map(normalizeJobItem),
    };
    const committed = commitSearchBatch(db, {
      cacheKey,
      rawPayload,
      ttlHours: args.cacheTtlHours,
      nowMs,
    });
    return {
      ok: true,
      cached: false,
      next_wait_hint_seconds: rate.recommended_jitter_seconds,
      ...committed,
      params_snapshot: paramsSnapshot,
    };
  } finally {
    db.close();
  }
}

async function cmdDetail(args, paths) {
  assertNotLocked(paths);
  if (!args.jobId && !args.securityId) {
    throw new Error("detail 需要提供 --job-id 或 --security-id");
  }

  const queryObj = {};
  if (args.jobId) queryObj.encryptJobId = String(args.jobId).trim();
  if (args.securityId) queryObj.securityId = String(args.securityId).trim();
  if (args.lid) queryObj.lid = String(args.lid).trim();

  const cacheKeyObj = args.jobId
    ? { encryptJobId: String(args.jobId).trim() }
    : { securityId: String(args.securityId).trim() };

  const db = openStore(paths.cacheDbPath);
  try {
    const cacheKey = makeCacheKey("detail", cacheKeyObj);
    if (!args.noCache) {
      const hit = getCache(db, cacheKey);
      if (hit) {
        return { ok: true, cached: true, cached_at: hit.created_at, expires_at: hit.expires_at, job: hit.data };
      }
    }

    const rate = tryAcquireRateLimit(db, "detail");
    if (!rate.allowed) {
      return { ok: false, rate_limited: true, wait_seconds: rate.wait_seconds, message: rate.reason };
    }

    const searchBrowser = await browserEnsure(paths.profileDir, args.port);
    syncSessionMetaOnBrowserStart(paths.sessionMetaPath, searchBrowser);
    const target = await getOrCreateZhipinTarget(args.port);

    // 联网前同 CDP 会话实时复核账号指纹，防止 doctor 跑完后被换号
    const liveCheck = await verifyLiveAccountInSession(target.webSocketDebuggerUrl, paths);
    if (!liveCheck.ok) {
      return liveCheck;
    }

    const qs = new URLSearchParams(queryObj).toString();

    const res = await inPageFetchJson(target.webSocketDebuggerUrl, {
      url: `${DEFAULT_BASE_URL}/wapi/zpgeek/job/detail.json?${qs}`,
      method: "GET",
    });

    const riskReason = isRiskResponse({
      httpStatus: res.status,
      code: res.json?.code,
      pageUrl: res.verifyPage ? (res.pageUrlAfter || res.pageUrl) : (res.pageUrlAfter || res.finalUrl),
      rawJsonMissing: res.rawJsonMissing,
      leftZhipinDomain: res.leftZhipinDomain,
    });
    if (riskReason) {
      writeRiskLock(paths.riskLockPath, { reason: riskReason, http_status: res.status, code: res.json?.code ?? null, endpoint: "detail" });
      return { ok: false, locked: true, reason: riskReason, message: "已触发风控锁并保留浏览器窗口，零重试退出。" };
    }

    if (res.json?.code !== 0) {
      return { ok: false, http_status: res.status, api_code: res.json?.code ?? null, message: res.json?.message || res.rawSnippet || "详情接口返回非 0" };
    }

    const job = normalizeJobDetail(res.json?.zpData, args.jobId);
    setCache(db, cacheKey, "detail", job, args.cacheTtlHours);
    return { ok: true, cached: false, next_wait_hint_seconds: rate.recommended_jitter_seconds, job };
  } finally {
    db.close();
  }
}

// ── 参数解析 ────────────────────────────────────────────────────────
function parseArgs(argv) {
  const args = {
    cmd: argv[0] || "",
    sub: "",
    port: DEFAULT_PORT,
    stateDir: "",
    profileDir: "",
    query: "",
    city: "",
    salary: "",
    experience: "",
    education: "",
    scale: "",
    industry: "",
    stage: "",
    jobType: "",
    page: 1,
    pageSize: 15,
    jobId: "",
    securityId: "",
    lid: "",
    noCache: false,
    cacheTtlHours: DEFAULT_CACHE_TTL_HOURS,
    noAutoStart: false,
    stopAfter: false,
    fastTest: false,
    profile: "",
    ledger: "",
    forceRetest: false,
    help: false,
  };

  let start = 1;
  if (args.cmd === "browser" && argv[1] && !argv[1].startsWith("-")) {
    args.sub = argv[1];
    start = 2;
  }

  for (let i = start; i < argv.length; i += 1) {
    const t = argv[i];
    if (t === "--help" || t === "-h") { args.help = true; }
    else if (t === "--no-cache") { args.noCache = true; }
    else if (t === "--no-auto-start") { args.noAutoStart = true; }
    else if (t === "--stop-after") { args.stopAfter = true; }
    else if (t === "--force-retest") { args.forceRetest = true; }
    else if (t === "--fast-test") { args.fastTest = true; } // 保留参数但硬编码不允许低于 45s
    else if (t === "--port") { args.port = Number(argv[++i]); }
    else if (t === "--state-dir") { args.stateDir = argv[++i]; }
    else if (t === "--profile-dir") { args.profileDir = argv[++i]; }
    else if (t === "--profile") { args.profile = argv[++i]; }
    else if (t === "--ledger") { args.ledger = argv[++i]; }
    else if (t === "--query") { args.query = argv[++i]; }
    else if (t === "--city") { args.city = argv[++i]; }
    else if (t === "--salary") { args.salary = argv[++i]; }
    else if (t === "--experience") { args.experience = argv[++i]; }
    else if (t === "--education") { args.education = argv[++i]; }
    else if (t === "--scale") { args.scale = argv[++i]; }
    else if (t === "--industry") { args.industry = argv[++i]; }
    else if (t === "--stage") { args.stage = argv[++i]; }
    else if (t === "--job-type") { args.jobType = argv[++i]; }
    else if (t === "--page") { args.page = Number(argv[++i]); }
    else if (t === "--page-size") { args.pageSize = Number(argv[++i]); }
    else if (t === "--job-id") { args.jobId = argv[++i]; }
    else if (t === "--security-id") { args.securityId = argv[++i]; }
    else if (t === "--lid") { args.lid = argv[++i]; }
    else if (t === "--cache-ttl-hours") { args.cacheTtlHours = Number(argv[++i]); }
    else if (t.startsWith("--")) {
      throw new Error(`不支持或已物理移除的参数: ${t}`);
    }
  }
  return args;
}

function printHelp() {
  process.stdout.write(
    [
      "boss_recon.mjs — 零依赖 BOSS 直聘低频只读侦察引擎 (Node.js 22+ 原生 CDP WebSocket)",
      "",
      "子命令:",
      "  doctor [--no-auto-start] [--stop-after]     探测风控锁、9222 连通性与小号登录态",
      "  search --query <词> [--city 深圳] [--salary 20-50K] [--experience 1-3年] [--education 本科]",
      "         [--scale 100-499人] [--stage A轮] [--industry 人工智能] [--job-type 全职]",
      "         [--profile <画像.md>] [--ledger <台账.md>] [--force-retest]",
      "         [--page 1] [--page-size 15] [--no-cache] [--cache-ttl-hours 6]",
      "  detail --job-id <id> --security-id <sid> [--lid <lid>] [--no-cache]",
      "  browser status|ensure|reload|stop           管理独立 9222 小号浏览器（精准停机不误杀主号）",
      "  unlock                                      人工确认页面正常后显式解除 risk_lock.json",
      "  confirm-account                             人工核实确为备用小号后解除 ACCOUNT_CHANGED_GUARD",
      "  dict                                        输出内置城市/薪资/学历/规模等筛选字典 JSON",
      "",
      "全局选项: --port 9222  --state-dir <目录>  --profile-dir <目录>",
      "",
      "安全红线: 物理无 welfare / active 参数，无任何写操作接口；两次线上请求硬性间隔 45–75 秒。",
    ].join("\n") + "\n",
  );
}

async function main() {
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

  const paths = resolvePaths({ stateDir: args.stateDir, profileDir: args.profileDir });

  try {
    let out;
    if (args.cmd === "dict") {
      out = { ok: true, dictionaries: DICTIONARIES };
    } else if (args.cmd === "unlock") {
      const removed = clearRiskLock(paths.riskLockPath);
      out = { ok: true, unlocked: removed, risk_lock_path: paths.riskLockPath };
    } else if (args.cmd === "confirm-account") {
      out = confirmAccountGuard(paths.accountGuardPath);
    } else if (args.cmd === "browser") {
      if (args.sub === "status") {
        const ver = await getCdpVersion(args.port);
        out = { ok: true, running: Boolean(ver), port: args.port, browser: ver?.Browser || "", profile_dir: paths.profileDir, reused_legacy_profile: paths.reusedLegacyProfile };
      } else if (args.sub === "ensure") {
        const res = await browserEnsure(paths.profileDir, args.port);
        syncSessionMetaOnBrowserStart(paths.sessionMetaPath, res);
        out = { ok: true, ...res };
      } else if (args.sub === "stop") {
        out = { ok: true, ...(await browserStop(paths.profileDir, args.port)) };
      } else if (args.sub === "reload") {
        await browserStop(paths.profileDir, args.port);
        await sleep(1000);
        const res = await browserEnsure(paths.profileDir, args.port);
        syncSessionMetaOnBrowserStart(paths.sessionMetaPath, res);
        out = { ok: true, ...res };
      } else {
        throw new Error(`未知 browser 子命令: "${args.sub}"，可选: status|ensure|reload|stop`);
      }
    } else if (args.cmd === "doctor") {
      out = await cmdDoctor(args, paths);
    } else if (args.cmd === "search") {
      out = await cmdSearch(args, paths);
    } else if (args.cmd === "detail") {
      out = await cmdDetail(args, paths);
    } else {
      throw new Error(`未知子命令: "${args.cmd}"，运行 --help 查看帮助`);
    }

    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    process.exit(out.ok ? 0 : 1);
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, error: err.message, locked: Boolean(err.lock) }, null, 2) + "\n");
    process.exit(err.exitCode || 1);
  }
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntry) {
  main();
}
