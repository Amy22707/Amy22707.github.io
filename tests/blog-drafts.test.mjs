import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../scripts/studio-sync-core.mjs';
import { checkOutgoing } from '../scripts/blog-drafts.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'blog-drafts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = (...args) => git(root, args).stdout.trim();
  run('init', '-q');
  run('config', 'user.name', 'Test');
  run('config', 'user.email', 'test@example.invalid');
  run('config', 'commit.gpgsign', 'false');
  run('config', 'core.hooksPath', '.git/hooks');
  writeFileSync(join(root, '.git/hooks/pre-commit'), readFileSync('.githooks/pre-commit'), { mode: 0o755 });
  // Use the real hooks and module, but only synthetic posts and local commits.
  mkdirSync(join(root, 'scripts'));
  writeFileSync(join(root, '.git/info/exclude'), '/scripts/\n');
  const module = new URL('../scripts/blog-drafts.mjs', import.meta.url);
  writeFileSync(join(root, 'scripts/blog-drafts.mjs'), `export * from ${JSON.stringify(module.href)};`);
  const post = 'src/content/blog/nested/test post.mdx';
  mkdirSync(join(root, 'src/content/blog/nested'), { recursive: true });
  const write = draft => writeFileSync(join(root, post), `---\ntitle: Test\ndraft: ${draft} # status\n---\nBody\n`);
  writeFileSync(join(root, 'README.md'), 'public');
  return { root, run, post, write };
}

test('commit all excludes drafts; changing to false publishes the file', t => {
  const { root, run, post, write } = fixture(t);
  write(true);
  run('add', '.');
  run('commit', '-m', 'public');
  assert.equal(run('ls-tree', '-r', '--name-only', 'HEAD'), 'README.md');
  assert.match(readFileSync(join(root, post), 'utf8'), /draft: true/);
  write(false);
  run('add', '.');
  run('commit', '-m', 'publish');
  assert.match(run('show', 'HEAD:' + post), /draft: false/);
  checkOutgoing(root, 'HEAD');
  write(true);
  writeFileSync(join(root, 'README.md'), 'next');
  run('commit', '-am', 'other changes');
  assert.match(run('show', 'HEAD:' + post), /draft: false/);
  assert.match(readFileSync(join(root, post), 'utf8'), /draft: true/);
});

test('a draft-only commit stops; a draft in an intermediate commit blocks push', t => {
  const { root, run, post, write } = fixture(t);
  run('add', 'README.md');
  run('commit', '-m', 'base');
  const base = run('rev-parse', 'HEAD');
  write(true);
  run('add', '.');
  assert.throws(() => run('commit', '-m', 'draft'), /Only drafts/);
  assert.equal(run('diff', '--cached', '--name-only'), '');
  run('add', post);
  run('commit', '--no-verify', '-m', 'bypassed');
  write(false);
  run('commit', '-am', 'later publication');
  assert.throws(() => checkOutgoing(root, 'HEAD', base), /Push blocked/);
});
