import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scripts = process.env.PREFLIGHT_SCRIPTS || fileURLToPath(new URL('../skills/pre-flight/scripts/', import.meta.url));
function project(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pre-flight-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const cwd = join(dir, 'app');
  mkdirSync(cwd);
  return cwd;
}

for (const overlay of [true, false]) {
  test(`drift uses the first added idea, overlay=${overlay}`, t => {
    const cwd = project(t);
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], {cwd}).toString().trim();
    git('init', '-q');
    if (overlay) git('commit', '--allow-empty', '-qm', 'export');
    const record = body => {
      writeFileSync(join(cwd, 'idea.md'), body);
      git('add', 'idea.md');
      git('commit', '-qm', body);
    };
    record('Original buyer and job');
    const first = git('rev-parse', 'HEAD');
    git('rm', 'idea.md');
    git('commit', '-qm', 'remove');
    record('New buyer');
    const discover = () => JSON.parse(execFileSync(process.execPath, [join(scripts, 'discover.mjs')], {cwd}));
    writeFileSync(join(cwd, 'fly.toml'), `app = "app-21" # prod`);
    assert.deepEqual(discover(), {commit:first, original:'Original buyer and job', fly:'https://app-21.fly.dev', progress:null});
    writeFileSync(join(cwd, 'MVP-PROGRESS.md'), 'Docs: https://example.com/docs\nLive URL: [app](https://buyer.example.com/)');
    assert.equal(discover().progress, 'https://buyer.example.com/');
  });
}

async function app(t) {
  const cwd = project(t);
  const posts = [];
  const server = createServer((req, res) => {
    const path = req.url;
    const page = body => {
      res.setHeader('content-type', 'text/html');
      res.end(`<!doctype html><body>${body}<!--${' '.repeat(550)}--></body>`);
    };
    if (path === '/email') return page('<form action="/join" method="post"><input type="email" name="email"><button type="submit">Sign up</button></form><a href="/oauth/good">Continue with Google</a>');
    if (path === '/join' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', () => { posts.push(new URLSearchParams(body).get('email')); page('Confirmation sent'); });
      return;
    }
    if (path === '/login') return page(`<button onclick="location.href='/oauth/good'">Continue with Google</button>`);
    if (path.startsWith('/oauth/')) {
      const target = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      if (path !== '/oauth/no-id') target.searchParams.set('client_id', 'client');
      if (path !== '/oauth/no-uri') target.searchParams.set('redirect_uri', path === '/oauth/supabase' ? 'https://demo.supabase.co/auth/v1/callback' : origin + '/auth/callback');
      if (path === '/oauth/evil') target.hostname = 'accounts.google.com.attacker.test';
      if (path === '/oauth/wrong') target.searchParams.set('redirect_uri', 'https://attacker.test/auth/callback');
      res.writeHead(302, {location:target.href}).end();
      return;
    }
    if (req.headers.cookie === 'session=private-test-value') return page(`
      <button>Sign out</button>
      <button id="start" onclick="document.querySelector('#repeat').hidden=false">Start</button>
      <button hidden id="repeat" onclick="this.id='done'">Again</button>`);
    if (path === '/') return page('<a href="/login">Log in</a>');
    page(`<a href="/oauth${path}">Continue with Google</a>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function run(question, path, status, env = {}, ...args) {
    const file = question === 1 ? 'output' : 'trace';
    const result = await promisify(execFile)('bash', [join(scripts, `probe-${file}.sh`), origin + path, ...args], {
      cwd, env:{PATH:process.env.PATH, HOME:process.env.HOME, PREFLIGHT_PLAYWRIGHT:process.env.PREFLIGHT_PLAYWRIGHT, PREFLIGHT_CHROMIUM:process.env.PREFLIGHT_CHROMIUM, ...env}, timeout:30000,
    }).catch(error => error);
    assert.equal(result.code ?? 0, status, result.stderr + result.stdout);
    const json = JSON.parse(result.stdout);
    assert.deepEqual(JSON.parse(readFileSync(join(cwd, `pre-flight-trace/q${question}-${file}.json`))), json);
    assert.doesNotMatch(result.stdout + result.stderr, /private-test-value|state\.json|no email input/i);
    return json;
  }
  return {run, posts, cwd};
}

test('Q1 follows a real login button and validates the provider, client and bound callback', async t => {
  const {run, posts} = await app(t);
  for (const [path, ok] of [['/',true], ['/supabase',true], ['/no-id',false], ['/no-uri',false], ['/wrong',false], ['/evil',false]]) {
    const report = await run(1, path, ok ? 0 : 1, {PREFLIGHT_SUPABASE_ORIGIN:'https://demo.supabase.co',
      PREFLIGHT_PLAYWRIGHT: path === '/' ? process.env.PREFLIGHT_PLAYWRIGHT : undefined});
    assert.equal(report.pass, ok, path);
    assert.equal(report.checks.oauth_redirect_ok, ok);
  }
  assert.equal((await run(1, '/supabase', 1, {PREFLIGHT_PLAYWRIGHT:undefined})).checks.oauth_redirect_ok, false);
  assert.deepEqual(posts, []);
});

test('Q2 without state asks for manual login, never a pass or an email error', async t => {
  const {run} = await app(t);
  const report = await run(2, '/', 2);
  assert.equal(report.login, 'manual');
  assert.equal(report.pass, null);
  assert.equal(report.manual_verification_required, true);
});

test('Q2 traces actual authenticated actions and rejects expired or unsafe state', async t => {
  const {run, cwd} = await app(t);
  const state = join(cwd, '..', 'state.json');
  const options = {PREFLIGHT_FLOW:JSON.stringify([['#start','#repeat'],['#repeat','#done']])};
  const trace = status => run(2, '/', status, options, '--storage-state', state);
  const save = value => writeFileSync(state, JSON.stringify({cookies:[{name:'session',value,domain:'127.0.0.1',path:'/',expires:-1,httpOnly:true,secure:false,sameSite:'Lax'}],origins:[]}), {mode:0o600});
  save('private-test-value');
  const report = await trace(0);
  assert.equal(report.pass, true);
  assert.equal(report.login, 'authenticated');
  for (const name of ['first-value','second-value']) {
    const step = report.playwright_output.steps.find(s => s.name === name);
    assert.ok(step.ok && step.ms >= 0);
    assert.equal(readFileSync(join(cwd,step.screenshot)).subarray(1,4).toString(), 'PNG');
  }
  save('expired');
  assert.equal((await trace(1)).pass, false);
  const inside = join(cwd, 'state.json');
  writeFileSync(inside, readFileSync(state), {mode:0o600});
  assert.equal((await run(2, '/', 1, options, '--storage-state', inside)).pass, false);
});

test('Q1 and Q2 retain email signup even when an OAuth alternative is present', async t => {
  const {run, posts} = await app(t);
  assert.equal((await run(1, '/email', 0, {PREFLIGHT_PLAYWRIGHT:undefined})).checks.signup_persisted, 'true');
  assert.equal((await run(2, '/email', 0)).pass, true);
  assert.equal(posts.length, 2);
  for (const email of posts) assert.match(email, /^pre-flight\+\d+@example.com$/);
});
