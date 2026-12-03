import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CHECKER_PATH = fileURLToPath(
  new URL('../skills/loopnote/scripts/check-loopnote.mjs', import.meta.url),
);

// Builds a temporary directory holding an executable fake `loopnote` that prints the given
// version (or, when `noBinary` is set, holds no `loopnote` at all), prepends it to PATH, and
// runs the real checker as a child process against that environment.
function runCheckerWithFakeVersion(version, { noBinary = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'check-loopnote-'));
  try {
    if (!noBinary) {
      const binPath = join(dir, 'loopnote');
      writeFileSync(
        binPath,
        `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(version)} + '\\n');\n`,
      );
      chmodSync(binPath, 0o755);
    }
    const result = spawnSync(process.execPath, [CHECKER_PATH], {
      encoding: 'utf8',
      // The no-binary case must not fall through to a real globally-installed `loopnote`
      // elsewhere on the host PATH, so it gets an isolated PATH holding only this empty
      // temp directory; every other case prepends the fake binary's directory to the real
      // PATH so the fake is found first.
      env: { ...process.env, PATH: noBinary ? dir : `${dir}:${process.env.PATH}` },
    });
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('2.3.0 yields the version line unchanged plus the conversation token', () => {
  const result = runCheckerWithFakeVersion('2.3.0');
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '2.3.0\nconversation\n');
  assert.equal(result.stderr, '');
});

test('2.4.1 yields the conversation token', () => {
  const result = runCheckerWithFakeVersion('2.4.1');
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '2.4.1\nconversation\n');
});

test('2.0.0 yields the version line unchanged plus the one-shot token', () => {
  const result = runCheckerWithFakeVersion('2.0.0');
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '2.0.0\none-shot\n');
  assert.equal(result.stderr, '');
});

test('2.1.9 yields the one-shot token', () => {
  const result = runCheckerWithFakeVersion('2.1.9');
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '2.1.9\none-shot\n');
});

test('2.2.0 yields the one-shot token', () => {
  const result = runCheckerWithFakeVersion('2.2.0');
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '2.2.0\none-shot\n');
});

test('an accepted version carrying build metadata still yields the conversation token', () => {
  const result = runCheckerWithFakeVersion('2.3.0+build.5');
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '2.3.0+build.5\nconversation\n');
});

test('a prerelease version leaves stdout empty, writes install guidance to stderr, and fails', () => {
  const result = runCheckerWithFakeVersion('2.3.0-rc.1');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(
    result.stderr,
    'npm install --global @shipwithai/loopnote@2.0.0\nRequires Node.js 24+ and Git 2.43.0+.\n',
  );
});

test('a 1.x version leaves stdout empty, writes install guidance to stderr, and fails', () => {
  const result = runCheckerWithFakeVersion('1.9.9');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(
    result.stderr,
    'npm install --global @shipwithai/loopnote@2.0.0\nRequires Node.js 24+ and Git 2.43.0+.\n',
  );
});

test('a 3.x version leaves stdout empty, writes install guidance to stderr, and fails', () => {
  const result = runCheckerWithFakeVersion('3.0.0');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(
    result.stderr,
    'npm install --global @shipwithai/loopnote@2.0.0\nRequires Node.js 24+ and Git 2.43.0+.\n',
  );
});

test('a non-zero exit from the probe leaves stdout empty, writes install guidance to stderr, and fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'check-loopnote-'));
  try {
    const binPath = join(dir, 'loopnote');
    writeFileSync(binPath, '#!/usr/bin/env node\nprocess.exitCode = 1;\n');
    chmodSync(binPath, 0o755);
    const result = spawnSync(process.execPath, [CHECKER_PATH], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(
      result.stderr,
      'npm install --global @shipwithai/loopnote@2.0.0\nRequires Node.js 24+ and Git 2.43.0+.\n',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('no loopnote on PATH at all leaves stdout empty, writes install guidance to stderr, and fails', () => {
  const result = runCheckerWithFakeVersion(undefined, { noBinary: true });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(
    result.stderr,
    'npm install --global @shipwithai/loopnote@2.0.0\nRequires Node.js 24+ and Git 2.43.0+.\n',
  );
});
