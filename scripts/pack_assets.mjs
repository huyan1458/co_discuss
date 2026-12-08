/** Stage the companion npm package from the built web files and upstream skill trees. */
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const staging = join(root, 'packages', 'assets');
const generated = ['web', 'skills.json', 'objects', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'WEB_NOTICES.md', 'ANTHROPIC.md'];
const optional_skills = ['docx', 'pdf', 'pptx', 'xlsx'];

function clean() {
  if (realpathSync(staging).toLowerCase() !== staging.toLowerCase()) throw new Error('Unexpected asset staging path');
  for (const name of generated) rmSync(join(staging, name), { recursive: true, force: true });
}

/** Store each byte-identical skill file once while recording every original path. */
function collect_skill(directory, files, prefix = '') {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const source = join(directory, entry.name);
    const path = posix.join(prefix, entry.name);
    if (/^(?:__pycache__|maintenance\.md|test_.*\.py)$|\.(?:pyc|log)$/.test(entry.name)) continue;
    if (entry.isDirectory()) {
      collect_skill(source, files, path);
    } else if (entry.isFile()) {
      const bytes = readFileSync(source);
      const hash = createHash('sha256').update(bytes).digest('hex');
      const object = join(staging, 'objects', hash + posix.extname(entry.name));
      writeFileSync(object, bytes);
      files[path] = [hash + posix.extname(entry.name), statSync(source).mode & 0o777];
    } else {
      throw new Error(`Unexpected skill entry: ${source}`);
    }
  }
}

clean();
if (!process.argv.includes('--clean')) {
  mkdirSync(join(staging, 'objects'));
  const skills = {};
  for (const name of optional_skills) {
    skills[name] = {};
    collect_skill(join(root, 'skills', name), skills[name]);
  }
  writeFileSync(join(staging, 'skills.json'), JSON.stringify(skills));
  for (const name of ['office', 'pdfjs', 'katex', 'video-compress.js']) {
    const target = join(staging, 'web', name);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(root, 'web', name), target, { recursive: true, filter: path => !/quickjs-eval\.(?:js|wasm)$/.test(path) });
  }
  cpSync(join(root, 'LICENSE'), join(staging, 'LICENSE'));
  cpSync(join(root, 'docs', 'THIRD_PARTY_NOTICES.md'), join(staging, 'WEB_NOTICES.md'));
  cpSync(join(root, 'skills', 'THIRD_PARTY_NOTICES.md'), join(staging, 'THIRD_PARTY_NOTICES.md'));
  cpSync(join(root, 'skills', 'ANTHROPIC.md'), join(staging, 'ANTHROPIC.md'));
}
