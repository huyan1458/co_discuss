/** Focused tests for the unified 10-skill `skill_catalog`, frontmatter extraction, `$id`/`/id` promotion, and private isolation. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { packaged_skill_path } from '../runner/discussion_skills.mjs';
import {
  build_skill_catalog,
  explicit_skill_mentions,
  promoted_skill_paths,
  read_skill_frontmatter_description,
} from '../runner/free_runner.mjs';

test('build_skill_catalog covers all 10 skills when enabled, excludes protocol/command skills, and respects capabilities', () => {
  const full = build_skill_catalog({
    capabilities: { model_generation: true, video_generation: true, juice_design: true, screen_acceptance: true, prompt_design: true },
  });
  const full_ids = full.map(item => item.id).sort();
  assert.deepEqual(full_ids, [
    'docx',
    'forum-browsing',
    'juice-design',
    'model-generation',
    'pdf',
    'pptx',
    'prompt-design',
    'screen-acceptance',
    'video-generation',
    'xlsx',
  ]);
  for (const item of full) {
    assert.ok(item.description && item.description.trim().length > 0, `${item.id} missing description`);
    assert.ok(existsSync(item.path), `${item.id} path missing: ${item.path}`);
  }
  assert.ok(!full_ids.includes('discuss-participant'));
  assert.ok(!full_ids.includes('discuss-host'));
  assert.ok(!full_ids.includes('workflow-creator'));

  const minimal = build_skill_catalog({
    capabilities: { model_generation: false, video_generation: false, juice_design: false, screen_acceptance: true },
  });
  assert.deepEqual(minimal.map(item => item.id).sort(), [
    'docx',
    'forum-browsing',
    'pdf',
    'pptx',
    'prompt-design',
    'screen-acceptance',
    'xlsx',
  ]);
});

test('build_skill_catalog deduplicates against selected_skills', () => {
  const docx_path = packaged_skill_path('docx');
  const prompt_path = packaged_skill_path('prompt-design');
  const catalog = build_skill_catalog({
    selected_skills: [docx_path, prompt_path],
    capabilities: { model_generation: true, video_generation: true, juice_design: true, screen_acceptance: true },
  });
  const ids = catalog.map(item => item.id);
  assert.ok(!ids.includes('docx'));
  assert.ok(!ids.includes('prompt-design'));
  assert.equal(ids.length, 8);
});

test('read_skill_frontmatter_description parses quoted, plain, and folded descriptions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codiscuss-frontmatter-'));
  try {
    const quoted = join(dir, 'quoted.md');
    writeFileSync(quoted, '---\nname: a\ndescription: "Quoted summary"\n---\nbody\n', 'utf8');
    assert.equal(read_skill_frontmatter_description(quoted), 'Quoted summary');

    const folded = join(dir, 'folded.md');
    writeFileSync(folded, '---\nname: b\ndescription: >-\n  First line\n  second line\n---\nbody\n', 'utf8');
    assert.equal(read_skill_frontmatter_description(folded), 'First line second line');

    const plain = join(dir, 'plain.md');
    writeFileSync(plain, '---\nname: c\ndescription: Simple line\n---\nbody\n', 'utf8');
    assert.equal(read_skill_frontmatter_description(plain), 'Simple line');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('explicit $id and /id mentions promote bundled and private skills and isolate private knowledge_directory', () => {
  const valid = new Set(['prompt-design', 'workflow-creator', 'experience-summary', 'my-private']);
  const hits = explicit_skill_mentions(
    [
      '请用 $prompt-design 优化一下，另外参考 https://example.com/prompt-design/foo 和 /workflow-creator',
      '试试 /experience-summary 和 $my-private。',
    ],
    valid,
  );
  assert.deepEqual(hits, ['prompt-design', 'workflow-creator', 'experience-summary', 'my-private']);

  const dir = mkdtempSync(join(tmpdir(), 'codiscuss-private-skill-'));
  try {
    const priv = join(dir, 'my-private');
    mkdirSync(priv, { recursive: true });
    writeFileSync(join(priv, 'SKILL.md'), '---\nname: my-private\ndescription: Private domain guide\n---\nsecret\n', 'utf8');

    const promoted = promoted_skill_paths(['用 $prompt-design 和 $my-private'], { knowledge_directory: dir });
    assert.deepEqual(promoted.sort(), [
      resolve(packaged_skill_path('prompt-design')),
      resolve(join(priv, 'SKILL.md')),
    ].sort());

    const owner_catalog = build_skill_catalog({ knowledge_directory: dir });
    assert.ok(owner_catalog.some(item => item.id === 'my-private' && item.description === 'Private domain guide'));

    const other_catalog = build_skill_catalog({});
    assert.ok(!other_catalog.some(item => item.id === 'my-private'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
