import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Sibling-checkout convention: the Loopnote CLI repository (`diff-review`) sits next to this
// repository, so its built binary is `../diff-review/dist/bin/loopnote.mjs` relative to this
// repository's root. Derived from this test file's own URL rather than written as one
// machine's absolute path, so the fallback resolves in any checkout (and in CI) instead of
// silently skipping everywhere but one developer's laptop. `LOOPNOTE_CLI_BIN` overrides it.
const DEFAULT_BIN_PATH = fileURLToPath(new URL('../../diff-review/dist/bin/loopnote.mjs', import.meta.url));
const BIN_PATH = process.env.LOOPNOTE_CLI_BIN ?? DEFAULT_BIN_PATH;
const BIN_EXISTS = existsSync(BIN_PATH);

const SKILL_PATH = fileURLToPath(new URL('../skills/loopnote/SKILL.md', import.meta.url));
const skill = readFileSync(SKILL_PATH, 'utf8');

const SKIP_MESSAGE =
  `No Loopnote CLI at ${BIN_PATH}; set LOOPNOTE_CLI_BIN to a built loopnote.mjs, or build one ` +
  `at the sibling-checkout default ${DEFAULT_BIN_PATH} (npm run build:runtime in the diff-review checkout).`;

function runHelp(subcommand) {
  return spawnSync(process.execPath, [BIN_PATH, subcommand, '--help'], { encoding: 'utf8' });
}

// Pulls every `--flag-name` option token out of Commander's own help output (the
// "  --flag-name <value>  description" lines), so this test derives the CLI's real flag set
// from the built binary rather than re-deriving it by hand.
function flagsFromHelp(helpOutput) {
  const flags = new Set();
  for (const match of helpOutput.matchAll(/--[a-z][a-z-]*/gu)) {
    flags.add(match[0]);
  }
  return flags;
}

// Extracts every `--flag-name` the skill text names in the context of the `wait`/`reply`
// invocations it documents, so the assertion below is "every flag the skill claims exists in
// the CLI's own help", not an arbitrary fixed list that could itself drift from the skill text.
function flagsNamedInSkillFor(command) {
  const flags = new Set();
  const pattern = new RegExp(`loopnote ${command}[^\`\\n]*`, 'gu');
  for (const match of skill.matchAll(pattern)) {
    for (const flagMatch of match[0].matchAll(/--[a-z][a-z-]*/gu)) {
      flags.add(flagMatch[0]);
    }
  }
  return flags;
}

test('wait --help exits 0 and lists options the skill can be checked against', { skip: !BIN_EXISTS && SKIP_MESSAGE }, () => {
  const result = runHelp('wait');
  assert.equal(result.status, 0, `wait --help exited ${result.status}: ${result.stderr}`);
  const flags = flagsFromHelp(result.stdout);
  assert.ok(flags.size > 0, 'wait --help listed no options at all');
});

test('reply --help exits 0 and lists options the skill can be checked against', { skip: !BIN_EXISTS && SKIP_MESSAGE }, () => {
  const result = runHelp('reply');
  assert.equal(result.status, 0, `reply --help exited ${result.status}: ${result.stderr}`);
  const flags = flagsFromHelp(result.stdout);
  assert.ok(flags.size > 0, 'reply --help listed no options at all');
});

test('every flag the skill names for `wait` exists in the built binary\'s own wait --help', { skip: !BIN_EXISTS && SKIP_MESSAGE }, () => {
  const result = runHelp('wait');
  const shipped = flagsFromHelp(result.stdout);
  const named = flagsNamedInSkillFor('wait');
  assert.ok(named.size > 0, 'the skill text named no --flag for wait at all');
  for (const flag of named) {
    assert.ok(shipped.has(flag), `skill names ${flag} for wait, but wait --help does not list it`);
  }
});

test('every flag the skill names for `reply` exists in the built binary\'s own reply --help', { skip: !BIN_EXISTS && SKIP_MESSAGE }, () => {
  const result = runHelp('reply');
  const shipped = flagsFromHelp(result.stdout);
  const named = flagsNamedInSkillFor('reply');
  assert.ok(named.size > 0, 'the skill text named no --flag for reply at all');
  for (const flag of named) {
    assert.ok(shipped.has(flag), `skill names ${flag} for reply, but reply --help does not list it`);
  }
});

test('an out-of-bounds --timeout exits with the status the skill attributes to invalid arguments', { skip: !BIN_EXISTS && SKIP_MESSAGE }, () => {
  const result = spawnSync(process.execPath, [BIN_PATH, 'wait', '--timeout', '9999'], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
});

test('running from a directory holding no session exits with the status the skill attributes to no session', { skip: !BIN_EXISTS && SKIP_MESSAGE }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'loopnote-no-session-'));
  try {
    const init = spawnSync('git', ['init', '--quiet'], { cwd: dir, encoding: 'utf8' });
    assert.equal(init.status, 0, `git init failed: ${init.stderr}`);
    const commit = spawnSync(
      'git',
      ['-c', 'user.email=t@t.invalid', '-c', 'user.name=t', 'commit', '--allow-empty', '--quiet', '-m', 'init'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(commit.status, 0, `git commit failed: ${commit.stderr}`);

    const result = spawnSync(process.execPath, [BIN_PATH, 'wait', '--timeout', '1'], { cwd: dir, encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
