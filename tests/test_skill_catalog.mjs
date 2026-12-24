/** Focused tests for `$id`/`/id` skill promotion into `task.skills` and private knowledge-directory isolation. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { packaged_skill_path } from '../runner/discussion_skills.mjs';
import { explicit_skill_mentions, promoted_skill_paths } from '../runner/free_runner.mjs';

test('explicit $id and /id mentions match valid IDs without matching URL path segments', () => {
  const valid = new Set(['prompt-design', 'workflow-creator', 'experience-summary', 'my-private']);
  const hits = explicit_skill_mentions(
    [
      '请用 $prompt-design 优化一下，另外参考 https://example.com/prompt-design/foo 和 /workflow-creator',
      '试试 /experience-summary 和 $my-private。',
    ],
    valid,
  );
  assert.deepEqual(hits, ['prompt-design', 'workflow-creator', 'experience-summary', 'my-private']);
});

test('promoted_skill_paths promotes bundled prompt-design and isolates member knowledge_directory skills', () => {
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

    const other_promoted = promoted_skill_paths(['用 $prompt-design 和 $my-private'], {});
    assert.deepEqual(other_promoted, [resolve(packaged_skill_path('prompt-design'))]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
