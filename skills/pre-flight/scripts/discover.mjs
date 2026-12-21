// Run from the project root. Discovery never contacts candidate URLs.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { normalize, isAbsolute, sep } from 'node:path';

const idea = normalize(process.argv[2] || 'idea.md');
if (isAbsolute(idea) || idea.split(sep).includes('..')) throw new Error('Use a repository-relative idea path');
const git = (...args) => execFileSync('git', ['--literal-pathspecs', ...args], {encoding:'utf8'});
const commit = git('log', '--diff-filter=A', '--format=%H', '--', idea).trim().split('\n').at(-1) || null;
const original = commit && git('show', `${commit}:./${idea}`);
const read = file => existsSync(file) ? readFileSync(file, 'utf8') : '';
const app = read('fly.toml').match(/^\s*app\s*=\s*(["'])([a-z0-9][a-z0-9-]*)\1\s*(?:#.*)?$/m)?.[2];
const fly = app ? `https://${app}.fly.dev` : null;
const lines = read('MVP-PROGRESS.md').split('\n');
const live = lines.filter(line => /\b(live|deploy(?:ed|ment)?|production|app url)\b/i.test(line));
const links = (live.length ? live : lines).join('\n').match(/https?:\/\/[^\s<>\])`"'|*]+/g) || [];
let progress = null;
if (new Set(links).size === 1 && URL.canParse(links[0])) {
  const url = new URL(links[0]);
  if (!url.username && !url.password) progress = url.origin + url.pathname;
}
console.log(JSON.stringify({commit, original, fly, progress}));
