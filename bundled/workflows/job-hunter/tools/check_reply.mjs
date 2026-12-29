#!/usr/bin/env node
/**
 * check_reply.mjs — 去 AI 味求职回复硬校验器（纯 Node.js 零依赖，通用无个人硬编码）
 *
 * 运行环境：Node.js 22.5+（推荐共议标准环境 Node 24+）
 *
 * 用法：
 *   node check_reply.mjs --mode greet|hr|business|tech [--profile 画像.md] (--text "正文" | --file draft.md)
 *
 * 输出 JSON: { ok, mode, language, unit, count, char_count, errors: [], warnings: [] }
 * 当 errors.length > 0 时退出码为 1。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VALID_MODES = new Set(["greet", "hr", "business", "tech"]);

const BANNED_PHRASES_SOFT_CHAT = [
  { term: "非常契合", hint: "删掉空话，直接说做过什么相关的事" },
  { term: "高度契合", hint: "删掉空话，直接说做过什么相关的事" },
  { term: "完美契合", hint: "删掉空话，直接说做过什么相关的事" },
  { term: "比较贴合", hint: "空洞匹配词，直接给具体做过的事" },
  { term: "高度匹配", hint: "删掉空话，直接给可验证结果" },
  { term: "非常匹配", hint: "删掉空话，直接给可验证结果" },
  { term: "十分匹配", hint: "删掉空话，直接给可验证结果" },
  { term: "匹配度很高", hint: "删掉空话，直接给可验证结果" },
  { term: "贵司强调", hint: "像机器复述 JD，改成直接回应对方关心的问题" },
  { term: "看到贵司", hint: "改成“看到这个岗位”或直接切入" },
  { term: "赋能", hint: "空洞大词，改成具体帮谁省了什么时间或解决了什么事" },
  { term: "生态位", hint: "黑话，删掉" },
  { term: "抓手", hint: "互联网黑话，删掉或说具体动作" },
  { term: "底层逻辑", hint: "黑话，说人话" },
  { term: "业务闭环", hint: "空泛互联网黑话，改成具体结果" },
  { term: "从0到1", hint: "改用“独立上线”或“独立做完”" },
  { term: "从 0 到 1", hint: "改用“独立上线”或“独立做完”" },
  { term: "租约", hint: "源码实现黑话，非技术主管看不懂，改成业务结果" },
  { term: "幂等", hint: "源码实现黑话，非技术主管看不懂，改成业务结果" },
  { term: "逆序哈希", hint: "源码实现黑话，非技术主管看不懂，改成业务结果" },
  { term: "评测集", hint: "内部术语，改成测试样本或真实效果" },
  // 客服腔与公文腔（硬拦截）
  { term: "感谢您的回复", hint: "客服腔，直接回应对方问题即可" },
  { term: "期待您的回复", hint: "客服腔，改成具体下一步动作" },
  { term: "针对您提到", hint: "客服腔，直接回答问题" },
  { term: "欢迎随时联系", hint: "客服腔，删掉" },
  { term: "尊敬的", hint: "公文腔，改成“您好”" },
  { term: "恳请", hint: "公文腔，改成“麻烦/方便”" },
  { term: "不胜感激", hint: "公文腔，过于书面" },
  { term: "期待与您", hint: "客套腔，改成“方便的话我发简历您先看”" },
  { term: "眼前一亮", hint: "浮夸套话，删掉" },
  { term: "本人从事", hint: "简历公文腔，改成“我主要做……”" },
  { term: "贵单位", hint: "公文腔，改成“这边”或直接说岗位" },
  { term: "敬请审阅", hint: "公文腔，改成“请您看看”" },
];

const WARN_PHRASES = [
  { term: "贵司", hint: "建议少用“贵司”，口语化一点更像真人" },
  { term: "深耕", hint: "偏套话，建议直接写年限或具体项目" },
];

function parseArgs(argv) {
  const args = { mode: "", text: null, file: null, profile: null, help: false };
  const seen = new Set();

  const setOnce = (key, value) => {
    if (seen.has(key)) {
      throw new Error(`参数 --${key} 不允许重复传入（防参数覆盖绕过）`);
    }
    seen.add(key);
    args[key] = value;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      args.help = true;
    } else if (token === "--mode" && i + 1 < argv.length) {
      setOnce("mode", String(argv[++i]).trim().toLowerCase());
    } else if (token.startsWith("--mode=")) {
      setOnce("mode", token.slice("--mode=".length).trim().toLowerCase());
    } else if (token === "--text" && i + 1 < argv.length) {
      setOnce("text", argv[++i]);
    } else if (token.startsWith("--text=")) {
      setOnce("text", token.slice("--text=".length));
    } else if (token === "--file" && i + 1 < argv.length) {
      setOnce("file", argv[++i]);
    } else if (token.startsWith("--file=")) {
      setOnce("file", token.slice("--file=".length));
    } else if (token === "--profile" && i + 1 < argv.length) {
      setOnce("profile", argv[++i]);
    } else if (token.startsWith("--profile=")) {
      setOnce("profile", token.slice("--profile=".length));
    } else {
      throw new Error(`未知或缺失值的参数: ${token}`);
    }
  }

  if (args.text !== null && args.file !== null) {
    throw new Error("--text 与 --file 不能同时传入");
  }
  return args;
}

function countChars(text) {
  return [...text].length;
}

function isEnglishDominant(text) {
  const noSpace = text.replace(/\s+/g, "");
  if (!noSpace) return false;
  const asciiLetters = (noSpace.match(/[A-Za-z]/g) || []).length;
  return asciiLetters / countChars(noSpace) > 0.6;
}

function countWords(text) {
  const parts = text.trim().split(/\s+/).filter(Boolean);
  return parts.length;
}

function normalizeFullwidth(text) {
  return text
    .replace(/[０-９Ａ-Ｚａ-ｚ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/．/g, ".")
    .replace(/，/g, ",")
    .replace(/　/g, " ");
}

/**
 * 解析候选人画像中的“必写限定词”规则。
 * 支持格式（自动忽略 HTML 注释）：
 *   - 禁用简写 -> 必写全称
 *   - 禁用简写 → 必写全称
 *   | 禁用简写 | 必写全称 |
 */
export function parseProfileQualifiers(markdown) {
  if (!markdown) return [];
  const cleaned = String(markdown).replace(/<!--[\s\S]*?-->/g, "");
  const rules = [];
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const arrowMatch = line.match(/^(?:[-*]\s*)?(.+?)\s*(?:->|→)\s*(.+?)$/);
    if (arrowMatch) {
      const forbidden = arrowMatch[1].replace(/^[`'"]+|[`'"]+$/g, "").trim();
      const required = arrowMatch[2].replace(/^[`'"]+|[`'"]+$/g, "").trim();
      if (forbidden && required && forbidden !== "禁用简写" && forbidden.length >= 2) {
        rules.push({ forbidden, required });
      }
      continue;
    }
    if (line.startsWith("|") && line.endsWith("|") && !line.includes("---")) {
      const cols = line.split("|").map((c) => c.trim()).filter(Boolean);
      if (cols.length >= 2 && cols[0] === "禁用简写") continue;
      if (cols.length >= 2 && cols[0].includes("->")) continue;
      if (cols.length === 2) {
        const forbidden = cols[0].replace(/^[`'"]+|[`'"]+$/g, "").trim();
        const required = cols[1].replace(/^[`'"]+|[`'"]+$/g, "").trim();
        if (forbidden && required && forbidden.length >= 2) {
          rules.push({ forbidden, required });
        }
      }
    }
  }
  return rules;
}

export function checkReply(rawText, mode, opts = {}) {
  const normalizedMode = String(mode || "").trim().toLowerCase();
  const errors = [];
  const warnings = [];

  if (!VALID_MODES.has(normalizedMode)) {
    return {
      ok: false,
      mode: normalizedMode,
      language: "zh",
      unit: "chars",
      count: 0,
      char_count: 0,
      errors: [`不支持的模式 "${mode}"，可选值: greet | hr | business | tech`],
      warnings: [],
    };
  }

  const text = String(rawText ?? "").replace(/^\uFEFF/, "").trim();
  const normalized = normalizeFullwidth(text);
  const charCount = countChars(text);
  const enMode = isEnglishDominant(text);
  const unit = enMode ? "words" : "chars";
  const count = enMode ? countWords(text) : charCount;

  if (charCount === 0) {
    return {
      ok: false,
      mode: normalizedMode,
      language: enMode ? "en" : "zh",
      unit,
      count: 0,
      char_count: 0,
      errors: ["回复正文不能为空"],
      warnings: [],
    };
  }

  // 1. 字数 / 词数校验
  if (enMode) {
    if (normalizedMode === "greet" && count > 35) {
      errors.push(`英文 greet（破冰首句）须 ≤ 35 words，当前为 ${count} words`);
    } else if ((normalizedMode === "hr" || normalizedMode === "business") && count > 65) {
      errors.push(`英文 ${normalizedMode} 须 ≤ 65 words，当前为 ${count} words`);
    } else if (normalizedMode === "tech" && count > 100) {
      errors.push(`英文 tech 须 ≤ 100 words，当前为 ${count} words`);
    }
  } else {
    if (normalizedMode === "greet") {
      if (charCount < 12 || charCount > 68) {
        errors.push(`greet（破冰首句）字数须在 12–68 字之间，当前为 ${charCount} 字`);
      }
    } else if (normalizedMode === "hr" || normalizedMode === "business") {
      if (charCount > 130) {
        errors.push(`${normalizedMode} 字数须 ≤ 130 字，当前为 ${charCount} 字`);
      }
    } else if (normalizedMode === "tech") {
      if (charCount > 200) {
        errors.push(`tech（回技术主管）字数须 ≤ 200 字，当前为 ${charCount} 字`);
      }
    }
  }

  const isSoftChat = normalizedMode === "greet" || normalizedMode === "hr" || normalizedMode === "business";

  // 2. 说明书格式特征
  // tech 模式同样禁止 ** 加粗与 1. / 2. 列表编号
  if (text.includes("**") || (isSoftChat && /__[^_\s]+__/.test(text))) {
    errors.push("禁止使用 Markdown 加粗符号 **");
  }
  const hasNumberedList =
    /(^|[\s。！？；:：])\d+[.、）)](?!\d)/.test(normalized) ||
    /(^|[\s。！？；:：])[(（]\d+[)）]/.test(normalized) ||
    /(^|[\s。！？；:：])[（(][一二三四五六七八九十]+[）)]/.test(text) ||
    /[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]/.test(text);

  if (hasNumberedList) {
    errors.push("禁止使用列表编号（如 1. / 2. / １． / (1) / （一） / ①）");
  }

  if (isSoftChat) {
    if (/(^|\r?\n)\s*#{1,6}\s+/.test(text) || /^#/.test(text) || text.includes(" #")) {
      errors.push("禁止使用 Markdown 标题符号 #");
    }
    if (/(^|\r?\n)\s*[-*•]\s+/.test(text)) {
      errors.push("禁止使用项目符号列表（- / * / •）");
    }
    const semicolonCount = (text.match(/[；;]/g) || []).length;
    if (semicolonCount > 1) {
      errors.push(`分号过多：最多允许 1 个，当前有 ${semicolonCount} 个`);
    }
    const openParens = (text.match(/[（(]/g) || []).length;
    const closeParens = (text.match(/[）)]/g) || []).length;
    const parenCount = Math.max(openParens, closeParens);
    if (parenCount > 1) {
      errors.push(`括号过多：最多允许 1 处，当前检测到 ${parenCount} 处`);
    }
    const lines = text.split(/\r?\n/);
    if (lines.length > 2) {
      errors.push(`换行过多：最多允许 2 行，当前为 ${lines.length} 行`);
    }
    // 单句连续 3 个及以上顿号（报菜名）
    for (const sentence of text.split(/[。！？!?\r\n]+/)) {
      const dunCount = (sentence.match(/、/g) || []).length;
      if (dunCount >= 3) {
        errors.push(`单句出现 ${dunCount} 个顿号（报菜名清单感太重），请精简到 2 项以内`);
        break;
      }
    }
    // 首先…其次… 逻辑套词
    if (/首先[\s\S]*其次/.test(text)) {
      errors.push("禁止使用“首先…其次…” AI 逻辑套词");
    }
    // greet 首句禁止 Emoji，且前 20 字禁止「看到岗位/看到这边/看到你们在招…」空话前戏（保护手机聊天列表单行 16~20 字黄金折叠预览位）
    if (normalizedMode === "greet" && /\p{Extended_Pictographic}/u.test(text)) {
      errors.push("greet（破冰首句）禁止带 Emoji 表情");
    }
    if (normalizedMode === "greet") {
      const head = text.slice(0, 22);
      if (/(看到|留意到|关注到|刷到).{0,6}(岗位|这个岗|这边|贵团队|团队|你们|贵部|招聘|在招|在找|强调)/.test(head)) {
        errors.push("greet（破冰首句）开头禁止写“看到岗位/看到这边在招…”空话前戏！手机列表折叠预览只露前 16–18 字，称呼后必须直接亮你自己的核心资历或硬作品（如“李工好，我做过两年AI工程研发，独立上线过…”）");
      }
    }
  }

  // 3. 高频 AI 套话、客服腔、公文腔与跨行业术语豁免
  if (isSoftChat) {
    for (const item of BANNED_PHRASES_SOFT_CHAT) {
      if (normalized.includes(item.term)) {
        errors.push(`命中禁用词「${item.term}」：${item.hint}`);
      }
    }

    // 上下文豁免：闭环 / 状态机 / 哈希 / 心跳
    if (text.includes("闭环") && !text.includes("业务闭环")) {
      const stripped = text.replace(/(电机|电流|电压|位置|速度|力矩|伺服|PID|反馈)?闭环(控制|检测|调节|反馈|系统|电路|测试)/g, "");
      if (stripped.includes("闭环")) {
        errors.push("命中禁用词「闭环」：互联网黑话，改成具体结果（工控/硬件如“闭环控制/闭环检测”可豁免）");
      }
    }
    if (text.includes("状态机")) {
      const stripped = text.replace(/(有限|传感器|协议|硬件|总线|电机)状态机/g, "");
      if (stripped.includes("状态机")) {
        errors.push("命中禁用词「状态机」：源码实现黑话，非技术主管看不懂（“有限状态机/传感器状态机”可豁免）");
      }
    }
    if (text.includes("心跳")) {
      const stripped = text.replace(/(医疗|设备|心率|生理|监护).{0,6}心跳|心跳(监测|检测|信号|波形|包)/g, "");
      if (stripped.includes("心跳")) {
        errors.push("命中禁用词「心跳」：源码实现黑话，请改成业务结果（“心跳检测/心跳包/医疗心跳监测”可豁免）");
      }
    }
    if (text.includes("哈希") && !text.includes("逆序哈希")) {
      const stripped = text.replace(/(一致性|局部敏感|加密|分布)?哈希(表|算法|函数|索引|冲突|校验)?/g, (m) => {
        return /(一致性哈希|哈希表|哈希算法|哈希函数|哈希索引|哈希冲突)/.test(m) ? "" : m;
      });
      if (stripped.includes("哈希")) {
        errors.push("命中禁用词「哈希」：源码实现黑话，请改成业务结果（“哈希表/一致性哈希”可豁免）");
      }
    }

    // 4. 通用规则：无具体出处修饰的裸“获官方推荐 / 官方背书”（不误杀“官方认证工程师”等合法证书）
    for (const term of ["获官方推荐", "官方推荐", "官方背书"]) {
      const idx = text.indexOf(term);
      if (idx !== -1) {
        const nearby = text.slice(Math.max(0, idx - 12), Math.min(text.length, idx + term.length + 12));
        const hasSource = /(博客|博主|社区|周刊|精选)/.test(nearby);
        if (!hasSource) {
          errors.push(`出现无具体出处修饰的「${term}」：请在紧邻处写明具体来源（如“官方技术博客/官方博主/社区精选”），避免夸大`);
          break;
        }
      }
    }
  } else {
    // tech 模式对高频空话给警告，不硬拦
    for (const term of ["赋能", "业务闭环", "抓手", "生态位", "底层逻辑", "非常契合", "高度契合", "完美契合"]) {
      if (text.includes(term)) {
        warnings.push(`tech 模式建议少用空话「${term}」，直接讲具体问题与取舍`);
      }
    }
  }

  // 5. 档案驱动必写限定词（全模式生效）
  const qualifiers = Array.isArray(opts.qualifiers) ? opts.qualifiers : [];
  for (const rule of qualifiers) {
    if (text.includes(rule.forbidden) && !text.includes(rule.required)) {
      errors.push(`命中候选人档案必写限定词红线：出现「${rule.forbidden}」时必须写明「${rule.required}」`);
    }
  }

  // 6. 软提示（warnings）
  if (isSoftChat) {
    for (const item of WARN_PHRASES) {
      if (text.includes(item.term)) {
        warnings.push(`建议优化「${item.term}」：${item.hint}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    mode: normalizedMode,
    language: enMode ? "en" : "zh",
    unit,
    count,
    char_count: charCount,
    errors,
    warnings,
  };
}

function printHelp() {
  process.stdout.write(
    [
      "用法: node check_reply.mjs --mode greet|hr|business|tech [--profile 画像.md] (--text \"...\" | --file draft.md)",
      "",
      "模式说明:",
      "  greet     打招呼破冰首句（中文 12–68 字 / 英文 ≤35 words，禁 Emoji/套话/编号）",
      "  hr        回复 HR 初筛追问（中文 ≤130 字 / 英文 ≤65 words）",
      "  business  回复老板/业务负责人（中文 ≤130 字 / 英文 ≤65 words）",
      "  tech      回复技术主管（中文 ≤200 字 / 英文 ≤100 words，仍禁 ** 加粗与 1. 编号）",
      "",
      "选项:",
      "  --profile <path>  读取候选人画像中的“禁用简写 -> 必写全称”红线规则",
      "  --text <string>   内联检查正文（推荐，与 --file 互斥且禁止重复传入）",
      "  --file <path>     读取草稿文件检查（与 --text 互斥且禁止重复传入）",
      "",
      "输出: JSON { ok, mode, language, unit, count, char_count, errors, warnings }；有错误时退出码为 1。",
    ].join("\n") + "\n",
  );
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, mode: "", char_count: 0, errors: [err.message], warnings: [] }, null, 2) + "\n");
    process.exit(1);
  }

  if (args.help) {
    printHelp();
    process.exit(0);
  }

  if (!args.mode) {
    process.stdout.write(JSON.stringify({ ok: false, mode: "", char_count: 0, errors: ["必须指定 --mode greet|hr|business|tech"], warnings: [] }, null, 2) + "\n");
    process.exit(1);
  }

  if (args.text === null && args.file === null) {
    process.stdout.write(JSON.stringify({ ok: false, mode: args.mode, char_count: 0, errors: ["必须指定 --text 或 --file"], warnings: [] }, null, 2) + "\n");
    process.exit(1);
  }

  let content = args.text;
  if (args.file !== null) {
    const resolved = path.resolve(args.file);
    try {
      content = fs.readFileSync(resolved, "utf8");
    } catch (err) {
      process.stdout.write(JSON.stringify({ ok: false, mode: args.mode, char_count: 0, errors: [`无法读取文件 ${resolved}: ${err.message}`], warnings: [] }, null, 2) + "\n");
      process.exit(1);
    }
  }

  let qualifiers = [];
  if (args.profile !== null) {
    const resolvedProfile = path.resolve(args.profile);
    try {
      const md = fs.readFileSync(resolvedProfile, "utf8");
      qualifiers = parseProfileQualifiers(md);
    } catch (err) {
      process.stdout.write(JSON.stringify({ ok: false, mode: args.mode, char_count: 0, errors: [`无法读取候选人画像 ${resolvedProfile}: ${err.message}`], warnings: [] }, null, 2) + "\n");
      process.exit(1);
    }
  }

  const result = checkReply(content, args.mode, { qualifiers });
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  process.exit(result.ok ? 0 : 1);
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntry) {
  main();
}
