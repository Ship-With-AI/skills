// Q1 and Q2 must classify the same entry, including client-rendered login pages.
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync, realpathSync, readFileSync, lstatSync, renameSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

const [, , probe, input, flag, stateFile] = process.argv;
const question = probe === 'output' ? 1 : 2;
const env = process.env;
const trace = env.TRACE_DIR || './pre-flight-trace';
const screens = join(trace, 'screens');
process.umask(0o077);
for (const dir of [trace, screens]) {
  mkdirSync(dir, {recursive:true});
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022)) throw new Error('Unsafe trace directory');
}

// Replace earlier evidence without following symlinks or preserving public file modes.
function save(path, data) {
  const tmp = `${path}.${randomUUID()}`;
  writeFileSync(tmp, data, {flag:'wx', mode:0o600});
  renameSync(tmp, path);
}
const report = {question, timestamp:new Date().toISOString(), pass:false};
const email = `pre-flight+${Date.now()}@example.com`;
const steps = [];
const oauth = /(?:continue|sign (?:up|in)|log in) (?:with )?(Google|GitHub|Microsoft|Apple)\b/i;
const entry = /^(?:sign up|register|try(?: now)?|get started|sign in|log ?in|login)$/i;
const emailInput = 'input[type=email], input[name=email]';
const providers = {google:'accounts.google.com', github:'github.com', microsoft:'login.microsoftonline.com', apple:'appleid.apple.com'};
let url, browser;

function sameApp(target) {
  return target.origin === url.origin && !target.username && !target.password;
}
function supabase(target) {
  return target.origin === env.PREFLIGHT_SUPABASE_ORIGIN && target.protocol === 'https:' && !target.username && !target.password;
}
function request(target, options) {
  return fetch(target, {redirect:'manual', signal:AbortSignal.timeout(15000), ...options});
}

// Read Location, never visit the provider or retain OAuth parameters in the report.
async function redirectOK(target, provider) {
  for (let hop = 0; hop < 6; hop++) {
    if (!sameApp(target) && !(supabase(target) && target.pathname === '/auth/v1/authorize')) return false;
    if (supabase(target)) {
      const back = target.searchParams.get('redirect_to');
      if (back && !sameApp(new URL(back))) return false;
    }
    const response = await request(target);
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (![301,302,303,307,308].includes(response.status) || !location) return false;
    target = new URL(location, target);
    if (target.origin !== `https://${providers[provider]}` || target.username || target.password) continue;
    const params = target.searchParams;
    if (params.getAll('client_id').length !== 1 || !params.get('client_id').trim() || params.getAll('redirect_uri').length !== 1) return false;
    const callback = new URL(params.get('redirect_uri'));
    return (sameApp(callback) && /^\/(?:api\/)?auth\/callback(?:\/\w+)?\/?$/.test(callback.pathname)) ||
      (supabase(callback) && callback.pathname === '/auth/v1/callback');
  }
  return false;
}

function playwright() {
  const require = createRequire(join(process.cwd(), 'package.json'));
  if (env.PREFLIGHT_PLAYWRIGHT) return require(env.PREFLIGHT_PLAYWRIGHT).chromium;
  for (const name of ['playwright', '@playwright/test']) {
    try { require.resolve(name); } catch { continue; }
    return require(name).chromium;
  }
}

async function step(page, name, action) {
  const start = Date.now();
  const screenshot = join(screens, `${steps.length + 1}-${name}.png`);
  const result = {name, ok:false, screenshot};
  steps.push(result);
  try {
    await action();
    result.ok = true;
  } finally {
    result.ms = Date.now() - start;
    save(screenshot, await page.screenshot({fullPage:true}));
  }
}

async function visit(page) {
  const response = await page.goto(url.href, {waitUntil:'networkidle', timeout:15000});
  if (!response?.ok() || !sameApp(new URL(page.url()))) throw new Error('landing');
}

async function inspect(page) {
  const buttons = page.locator('a:visible,button:visible,[role=button]:visible');
  const oauthButton = buttons.filter({hasText:oauth}).first();
  const emailBox = page.locator(emailInput).first();
  if (!await emailBox.count() && !await oauthButton.count()) {
    const cta = buttons.filter({hasText:entry}).first();
    if (await cta.count()) {
      const follow = async () => {
        await cta.click({timeout:5000});
        await page.waitForLoadState('networkidle', {timeout:10000});
        if (!sameApp(new URL(page.url()))) throw new Error('external login');
      };
      if (question === 2) await step(page, 'find-cta', follow);
      else await follow();
    }
  }
  if (await emailBox.count()) return {emailBox};
  if (await oauthButton.count()) return {button:oauthButton, provider:(await oauthButton.innerText()).match(oauth)[1].toLowerCase()};
  return {};
}

// Capture JS-initiated navigation (e.g. supabase.auth.signInWithOAuth) before it leaves the page.
async function destination(page, button) {
  const href = await button.getAttribute('href');
  if (href && !href.startsWith('#')) return new URL(href, page.url());
  await page.context().route('**/*', route => route.request().isNavigationRequest() ? route.fulfill({status:204}) : route.fallback());
  const [navigation] = await Promise.all([
    page.context().waitForEvent('request', {predicate:r => r.isNavigationRequest(), timeout:10000}),
    button.click({timeout:5000, noWaitAfter:true}),
  ]);
  return new URL(navigation.url());
}

// Static fallback for projects without a browser. Never infer an OAuth pass from button text.
function staticLogin(html, base) {
  const form = html.match(/<form\b[^>]*>[\s\S]*?<\/form>/gi)?.find(s => /<input\b[^>]*(?:type|name)=["']?email\b/i.test(s));
  if (form) return {action:form.match(/\baction=["']([^"']+)["']/i)?.[1]};
  const links = [...html.matchAll(/<(?:a|button)\b([^>]*)>([\s\S]*?)<\/(?:a|button)>/gi)];
  for (const [pattern, key] of [[oauth,'provider'], [entry,'next']]) {
    for (const [, attrs, body] of links) {
      const match = body.replace(/<[^>]+>/g,'').trim().match(pattern);
      if (!match) continue;
      const href = attrs.match(/\bhref=["']([^"']+)["']/i)?.[1];
      return {[key]:match[1]?.toLowerCase() || true, target:href && new URL(href, base)};
    }
  }
  return {};
}

async function output(html, status, page, login) {
  const checks = report.checks = {url_returns_2xx:status >= 200 && status < 300 && (login.provider ? html.trim().length > 0 : Buffer.byteLength(html) > 500),
    http_code:String(status), landing_bytes:Buffer.byteLength(html), internal_routes:[], signup_tested:false, signup_persisted:'unknown'};
  const routes = new Set();
  for (const [, href] of html.matchAll(/\bhref=["']([^"'#]+)["']/gi)) {
    if (!URL.canParse(href, url)) continue;
    const route = new URL(href, url);
    if (!sameApp(route) || routes.has(route.href)) continue;
    routes.add(route.href);
    const response = await request(route);
    await response.body?.cancel();
    checks.internal_routes.push({route:route.pathname, http:response.status});
    if (routes.size === 10) break;
  }
  checks.internal_routes_ok = checks.internal_routes.every(({http}) => http >= 200 && http < 400);
  if (login.provider) {
    report.auth = 'oauth';
    checks.oauth_redirect_ok = false;
    const target = page ? await destination(page, login.button) : login.target;
    if (target) checks.oauth_redirect_ok = await redirectOK(target, login.provider);
  } else {
    const action = page && login.emailBox ? await login.emailBox.evaluate(el => el.form?.getAttribute('action')) : login.action;
    if (action) {
      const target = new URL(action, page?.url() || url);
      if (!sameApp(target)) throw new Error('external signup');
      checks.signup_tested = true;
      checks.synthetic_email = email;
      const response = await request(target, {method:'POST', body:new URLSearchParams({email})});
      checks.signup_persisted = String(response.ok && /user[_-]?id|"id":|token|confirm|verification|sent/i.test(await response.text()));
    }
  }
  report.pass = checks.url_returns_2xx && checks.internal_routes_ok && checks.signup_persisted !== 'false' && checks.oauth_redirect_ok !== false;
}

function manual(login) {
  Object.assign(report, {login, pass:null, manual_verification_required:true});
}

// Only a private file outside the checkout and report directory, scoped to this one app.
function session() {
  const stat = lstatSync(stateFile);
  const path = realpathSync(stateFile);
  if (!stat.isFile() || (stat.mode & 0o077) || stat.uid !== process.getuid() || stat.nlink !== 1 ||
      [process.cwd(), realpathSync(trace)].some(root => !relative(root, path).startsWith(`..${sep}`))) throw new Error('unsafe state');
  const {cookies, origins} = JSON.parse(readFileSync(path, 'utf8'));
  if (!cookies.length && !origins.length || cookies.some(cookie => cookie.domain !== url.hostname) ||
      origins.some(item => item.origin !== url.origin)) throw new Error('wrong origin');
  return {cookies, origins};
}

async function traceOAuth() {
  report.auth = 'oauth';
  if (!stateFile) return manual('manual');
  const context = await browser.newContext({storageState:session(), serviceWorkers:'block'});
  await context.route('**/*', route => {
    const request = route.request();
    const target = new URL(request.url());
    return sameApp(target) || (!request.isNavigationRequest() && supabase(target)) ? route.continue() : route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await step(page, 'login', async () => {
    await visit(page);
    const marker = env.PREFLIGHT_SIGNED_IN ? page.locator(env.PREFLIGHT_SIGNED_IN) : page.getByText(/^(?:log ?out|sign out)$/i);
    await marker.first().waitFor({state:'visible'});
  });
  report.login = 'authenticated';
  if (!env.PREFLIGHT_FLOW) return manual('authenticated');
  const flow = JSON.parse(env.PREFLIGHT_FLOW);
  if (!Array.isArray(flow) || flow.length !== 2) throw new Error('two value steps required');
  for (const [index, pair] of flow.entries()) {
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(s => typeof s === 'string' && s.trim())) throw new Error('invalid step');
    const [action, expected] = pair;
    await step(page, index ? 'second-value' : 'first-value', async () => {
      const marker = page.locator(expected);
      if (await marker.isVisible()) throw new Error('no transition');
      await page.locator(action).click();
      await marker.waitFor({state:'visible', timeout:10000});
      if (!sameApp(new URL(page.url()))) throw new Error('outside app');
    });
  }
  report.pass = true;
}

async function traceEmail(page, box) {
  if (stateFile || !box) throw new Error('no supported signup');
  report.auth = 'email';
  await step(page, 'fill-signup', async () => {
    const action = await box.evaluate(el => el.form?.action);
    if (action && !sameApp(new URL(action))) throw new Error('external signup');
    await box.fill(email);
    const password = page.locator('input[type=password]').first();
    if (await password.count()) await password.fill(`PreFlight!${randomUUID()}`);
    await page.locator('button[type=submit],button:has-text("Sign up"),button:has-text("Continue")').first().click({timeout:5000});
    await page.waitForLoadState('networkidle', {timeout:10000});
  });
  await step(page, 'post-signup-state', async () => {
    if (!sameApp(new URL(page.url())) || /error|invalid|failed/i.test((await page.locator('body').innerText()).slice(0,500))) throw new Error('signup failed');
  });
  report.pass = true;
}

async function run() {
  url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || !sameApp(url) || url.search || url.hash) throw new Error('use a public URL');
  report.url = url.href;
  if (flag && (question !== 2 || flag !== '--storage-state' || !stateFile || process.argv.length !== 6)) throw new Error('invalid options');
  if (stateFile && (!isAbsolute(env.PREFLIGHT_PLAYWRIGHT || '') ||
      !relative(process.cwd(), realpathSync(env.PREFLIGHT_PLAYWRIGHT)).startsWith(`..${sep}`) ||
      (url.protocol !== 'https:' && !['localhost','127.0.0.1','[::1]'].includes(url.hostname)))) throw new Error('trusted runtime and origin required');
  const chromium = playwright();
  let page, login, html, status;
  if (question === 1 || !chromium) {
    const response = await request(url);
    status = response.status;
    html = await response.text();
    if (!response.ok) throw new Error('landing failed');
    if (question === 1) {
      const landing = join(trace, 'landing.html');
      save(landing, html);
      report.trace_files = {landing_html:landing};
    }
  }
  if (chromium) {
    browser = await chromium.launch({executablePath:env.PREFLIGHT_CHROMIUM});
    page = await browser.newPage({serviceWorkers:'block'});
    page.setDefaultTimeout(5000);
    if (question === 2) {
      report.mode = 'playwright';
      report.screens_dir = screens;
      await step(page, 'landing', () => visit(page));
    } else await visit(page);
    login = await inspect(page);
  } else {
    login = staticLogin(html, url);
    if (login.next && login.target && sameApp(login.target)) {
      const response = await request(login.target);
      if (!response.ok) throw new Error('signup unavailable');
      login = staticLogin(await response.text(), login.target);
    }
  }
  if (question === 1) return output(html, status, page, login);
  if (!page) {
    report.mode = 'http';
    report.skipped_reason = 'Playwright required for an end-to-end trace';
    return manual('manual');
  }
  if (login.provider) return traceOAuth();
  return traceEmail(page, login.emailBox);
}

try {
  await run();
} catch {
  // Playwright and file errors can contain private paths, URLs, selectors and auth data.
  report.pass = false;
  report.error = steps.find(s => !s.ok)?.name || (stateFile ? 'check private session and trusted runtime' : 'probe failed');
} finally {
  await browser?.close();
}
if (report.mode === 'playwright') {
  report.steps_ok = steps.filter(s => s.ok).length;
  report.steps_fail = steps.length - report.steps_ok;
  report.playwright_output = {mode:report.mode, steps};
}
const json = JSON.stringify(report, null, 2);
save(join(trace, `q${question}-${probe}.json`), json + '\n');
console.log(json);
process.exitCode = report.pass === null ? 2 : report.pass ? 0 : 1;
