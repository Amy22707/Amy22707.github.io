import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { load, JSON_SCHEMA } from 'js-yaml';
import { git } from './studio-sync-core.mjs';

const blog = 'src/content/blog/';
const files = output => output.split('\0').filter(path => /\.mdx?$/i.test(path));

function isDraft(source, path) {
  const header = source.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*\r?$/m);
  if (!header || header.index !== 0) throw new Error(`Missing front matter: ${path}`);
  let data;
  try { data = load(header[1], { schema: JSON_SCHEMA }); }
  catch { throw new Error(`Invalid front matter: ${path}`); }
  if (data?.draft === undefined) return false;
  if (typeof data.draft !== 'boolean') throw new Error(`Use draft: true or draft: false in ${path}`);
  return data.draft;
}

export function excludeDrafts(root) {
  // Git may use a temporary index for a partial commit. Preserve GIT_INDEX_FILE.
  const run = args => git(root, args, { env: process.env }).stdout;
  const paths = files(run(['diff', '--cached', '--no-renames', '--name-only', '-z', '--diff-filter=AMT', '--', blog]));
  const drafts = paths.filter(path => {
    const local = resolve(root, path);
    return isDraft(run(['show', ':' + path]), path) ||
      (existsSync(local) && isDraft(readFileSync(local, 'utf8'), path));
  });
  if (!drafts.length) return;
  const hasHead = git(root, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true }).status === 0;
  run(['--literal-pathspecs', ...(hasHead ? ['restore', '--staged'] : ['rm', '--cached', '-f']), '--', ...drafts]);
  console.log('Skipped local blog drafts:', drafts.join(', '));
  if (!run(['diff', '--cached', '--name-only', '-z'])) throw new Error('Only drafts were staged. Nothing to commit.');
}

export function checkOutgoing(root, tip, base) {
  // Checking only the tip would miss a draft removed by a later commit.
  const run = args => git(root, args).stdout;
  const exclude = base && !/^0+$/.test(base) ? ['^' + base] : ['--not', '--remotes=origin'];
  const commits = run(['rev-list', '--full-history', tip, ...exclude, '--', blog]);
  for (const commit of commits.trim().split('\n').filter(Boolean)) {
    const paths = files(run(['diff-tree', '--root', '-m', '-r', '--no-commit-id', '--no-renames',
      '--name-only', '-z', '--diff-filter=AMT', commit, '--', blog]));
    for (const path of paths) {
      if (isDraft(run(['show', commit + ':' + path]), path)) {
        throw new Error(`Push blocked: ${path} is a draft in ${commit.slice(0, 10)}. Remove it from unpublished history before pushing.`);
      }
    }
  }
}
