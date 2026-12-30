#!/usr/bin/env node
/**
 * check_reply.mjs — 纯物理格式与档案必写限定词快检器（纯 Node.js 零依赖，可选使用）
 *
 * 只做三项零歧义检查：
 *   1. CLI 参数互斥/防重复、文件可读与正文非空
 *   2. 纯文本聊天框格式污染（**、行首 # ；greet/hr/business 另查 Emoji 与行首列表符号）
 *   3. 候选人画像「必写限定词」专属小节里的 `禁用简写 -> 必写全称`（逐处检查）
 *
 * 不再对字数、文风、标点、词表或行业术语做硬报错。
 * 输出 JSON: { ok, mode, char_count, errors: [], warnings: [] }；errors.length > 0 时退出码为 1。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VALID_MODES = new Set(["greet", "hr", "business", "tech"]);
const PLAIN_CHAT_MODES = new Set(["greet", "hr", "business"]);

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

function stripArrowTerm(s) {
  return s.replace(/^[`'"]+|[`'"]+$/g, "").trim();
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 仅在 Markdown 的「必写限定词」专属小节或列表块内解析 `禁用简写 -> 必写全称`。
 * 遇到下一个标题或分隔线立即停止，防止误吞薪资区间等其它箭头行。
 */
export function parseProfileQualifiers(markdown) {
  if (!markdown) return [];
  const cleaned = String(markdown).replace(/<!--[\s\S]*?-->/g, "");
  const rules = [];
  let inBlock = false;
  let blockLevel = 0;

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    // 标题行：判断是否进入专属「必写限定词」小节，或离开当前块
    const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const title = headingMatch[2].trim();
      if (/^(?:\d+[.、]?\s*)?必写限定词/.test(title)) {
        inBlock = true;
        blockLevel = level;
      } else if (inBlock) {
        inBlock = false;
        blockLevel = 0;
      }
      continue;
    }

    // 分隔线：结束当前块
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(line)) {
      if (inBlock) {
        inBlock = false;
        blockLevel = 0;
      }
      continue;
    }

    // 列表引导行或小标签行：例如 `- **必写限定词清单**（... `禁用简写 -> 必写全称`）：`
    if (!inBlock && /^(?:[-*]\s*)?\*{0,2}必写限定词.*[:：]\s*$/.test(line)) {
      inBlock = true;
      blockLevel = 0;
      continue;
    }

    if (!inBlock) continue;

    // 块内解析 `禁用简写 -> 必写全称` / `→`
    const arrowMatch = line.match(/^(?:[-*]\s*)?(.+?)\s*(?:->|→)\s*(.+?)$/);
    if (arrowMatch) {
      const forbidden = stripArrowTerm(arrowMatch[1]);
      const required = stripArrowTerm(arrowMatch[2]);
      if (forbidden && required && forbidden !== "禁用简写" && forbidden.length >= 2) {
        rules.push({ forbidden, required });
      }
      continue;
    }

    // 块内解析两列表格 `| 禁用简写 | 必写全称 |`
    if (line.startsWith("|") && line.endsWith("|") && !line.includes("---")) {
      const cols = line.split("|").map((c) => c.trim()).filter(Boolean);
      if (cols.length === 2) {
        const forbidden = stripArrowTerm(cols[0]);
        const required = stripArrowTerm(cols[1]);
        if (forbidden && required && forbidden !== "禁用简写" && forbidden.length >= 2) {
          rules.push({ forbidden, required });
        }
      }
      continue;
    }

    // 如果是由列表引导行开启的块，遇到非规则普通列表项则退出
    if (blockLevel === 0 && /^[-*]\s+/.test(line)) {
      inBlock = false;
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
      char_count: 0,
      errors: [`不支持的模式 "${mode}"，可选值: greet | hr | business | tech`],
      warnings,
    };
  }

  const text = String(rawText ?? "").replace(/^\uFEFF/, "").trim();
  const charCount = countChars(text);

  if (charCount === 0) {
    return {
      ok: false,
      mode: normalizedMode,
      char_count: 0,
      errors: ["回复正文不能为空"],
      warnings,
    };
  }

  // 1. 纯文本聊天框格式污染拦截（所有模式检查 ** 与行首 # ）
  if (text.includes("**")) {
    errors.push("纯文本格式污染：检测到 Markdown 加粗符号 **");
  }
  if (/(^|\r?\n)\s*#{1,6}\s+/.test(text)) {
    errors.push("纯文本格式污染：检测到行首 Markdown 标题符号 #");
  }

  // greet / hr / business 额外检查 Emoji 与行首列表符号（BOSS 纯文本聊天框会露源码符号）
  if (PLAIN_CHAT_MODES.has(normalizedMode)) {
    if (/\p{Extended_Pictographic}/u.test(text)) {
      errors.push(`${normalizedMode} 模式检测到 Emoji 表情符号`);
    }
    if (/(^|\r?\n)\s*(?:[-*•]\s+|\d+[.、）)]\s+)/.test(text)) {
      errors.push(`${normalizedMode} 模式检测到行首列表符号（- / * / 1.）`);
    }
  }

  // 2. 画像「必写限定词」逐处检查：先屏蔽所有必写全称出现位置，再检测是否仍有裸简写
  const qualifiers = Array.isArray(opts.qualifiers) ? opts.qualifiers : [];
  for (const rule of qualifiers) {
    if (!rule?.forbidden || !rule?.required) continue;
    const masked = text.replace(new RegExp(escapeRegExp(rule.required), "g"), "\u0000".repeat(rule.required.length));
    if (masked.includes(rule.forbidden)) {
      errors.push(`命中必写限定词红线：存在未写全的「${rule.forbidden}」，须改为「${rule.required}」`);
    }
  }

  return {
    ok: errors.length === 0,
    mode: normalizedMode,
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
      "说明: 轻量纯格式与档案事实限定词快检器（不做字数与文风硬拦截，char_count 仅供参考）。",
      "",
      "选项:",
      "  --mode <mode>     greet | hr | business | tech（greet/hr/business 额外检查 Emoji 与行首列表符号）",
      "  --profile <path>  仅解析画像「必写限定词」专属小节/列表块内的 `禁用简写 -> 必写全称` 并逐处校验",
      "  --text <string>   内联检查正文（与 --file 互斥且禁止重复传入）",
      "  --file <path>     读取草稿文件检查（与 --text 互斥且禁止重复传入）",
      "",
      "输出: JSON { ok, mode, char_count, errors, warnings }；有错误时退出码为 1。",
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
