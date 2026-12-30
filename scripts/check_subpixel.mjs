#!/usr/bin/env node
/**
 * Read-only static check for sub-pixel jitter risks in core transcript styles and scrolling logic.
 * Exit code is 0 by default (report mode); pass --strict to fail when findings are present.
 */
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const strict = process.argv.includes("--strict");
const findings = [];

function check_css(rel, content, line_offset = 0) {
  const lines = content.split(/\r?\n/);
  lines.forEach((raw, index) => {
    const line = raw.trim();
    const n = index + 1 + line_offset;
    if (!line || line.startsWith("/*") || line.startsWith("*") || line.startsWith("//")) return;
    if (/(?:icon|iconify|badge|dot|orb|avatar)/i.test(line) && /\b(?:width|height):\s*(?:5|7|9|11|13|15|17|19|21)px\b/.test(line)) {
      findings.push(`${rel}:${n} [odd-icon] ${line.slice(0, 120)}`);
    }
    if (/align-items:\s*center/.test(line) && /\b(?:min-)?height:\s*(?:17|19|21|23|25|27|29|31|33)px\b/.test(line)) {
      findings.push(`${rel}:${n} [odd-flex-height] ${line.slice(0, 120)}`);
    }
  });
}

for (const rel of ["frontend/channel.css", "frontend/markdown.css"]) {
  const full = path.join(root, rel);
  if (fs.existsSync(full)) check_css(rel, fs.readFileSync(full, "utf8"));
}

for (const rel of ["frontend/MossRail.vue", "frontend/SchedulerDecision.vue", "frontend/ScheduleCard.vue"]) {
  const full = path.join(root, rel);
  if (!fs.existsSync(full)) continue;
  const txt = fs.readFileSync(full, "utf8");
  const match = txt.match(/<style[^>]*>([\s\S]*?)<\/style>/);
  if (!match) continue;
  const offset = txt.slice(0, match.index).split(/\r?\n/).length - 1;
  check_css(rel, match[1], offset);
}

const disc_path = path.join(root, "frontend/ChannelDiscussion.vue");
if (fs.existsSync(disc_path)) {
  const disc = fs.readFileSync(disc_path, "utf8");
  const grow = disc.match(/function grow_rows\(\) \{[\s\S]*?\n\}/);
  if (grow && /follow_destination\s*\(/.test(grow[0])) {
    findings.push("frontend/ChannelDiscussion.vue [grow-rows-integer-follow] grow_rows() uses follow_destination() instead of anchor drift compensation");
  }
  const dest = disc.match(/function follow_destination\([^)]*\) \{[\s\S]*?\n\}/);
  if (dest && !/visual_tail_room\s*\(/.test(dest[0])) {
    findings.push("frontend/ChannelDiscussion.vue [follow-destination-integer-tail] follow_destination() must derive tail target from visual_tail_room()");
  }
  if (/watch\(\[[^\]]*\bfree_working\b/.test(disc)) {
    findings.push("frontend/ChannelDiscussion.vue [watch-free-working-raw] watch() listens to raw free_working instead of stable free_working_slots");
  }
  const skeleton = disc.match(/<div[^>]*channel-loading-skeleton[^>]*>/);
  if (skeleton && /transcript_messages\.length/.test(skeleton[0])) {
    findings.push("frontend/ChannelDiscussion.vue [skeleton-transcript-length] loading skeleton must gate on view.messages.length, not transcript_messages.length");
  }
  const style_match = disc.match(/<style[^>]*>([\s\S]*?)<\/style>/);
  if (style_match) {
    const offset = disc.slice(0, style_match.index).split(/\r?\n/).length - 1;
    check_css("frontend/ChannelDiscussion.vue", style_match[1], offset);
  }
}

if (!findings.length) {
  console.log("check_subpixel: OK (0 findings in core transcript files)");
} else {
  console.log(`check_subpixel: ${findings.length} finding(s):`);
  for (const item of findings) console.log("  " + item);
  if (strict) process.exit(1);
}
