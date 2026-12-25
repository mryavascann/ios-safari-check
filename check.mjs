import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

const { SITE_URL, UDID, DEVICE, IOS, LANGUAGE_CODE } = process.env;
if (!SITE_URL || !UDID) throw new Error('SITE_URL and UDID are needed');
const PHONE = `${SITE_URL}/recipient.html`;
const SAFARI = 'com.apple.mobilesafari';
mkdirSync('out', { recursive: true });

const started = Date.now();
const steps = [];
const note = (name, ok, detail = '') => {
  const step = { at: Math.round((Date.now() - started) / 1000), name, ok, detail };
  steps.push(step);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${step.at}s ${name}${detail ? ` | ${detail}` : ''}`);
  writeFileSync('out/result.json', JSON.stringify({ device: DEVICE, ios: IOS, language: LANGUAGE_CODE, steps }, null, 2));
};
const simctl = (...args) => execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const shot = (name) => simctl('io', UDID, 'screenshot', `out/${name}.png`);

/* WebDriver over plain HTTP: the first session builds a helper app, which takes longer than fetch waits. */
let session = '';
function send(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const request = http.request({ host: '127.0.0.1', port: 4723, method, path, headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {} }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => {
        const value = text ? JSON.parse(text).value : null;
        if (response.statusCode >= 400) reject(new Error(`${path.split('/').pop()}: ${String(value?.message ?? text).slice(0, 300)}`));
        else resolve(value);
      });
    });
    request.on('error', reject);
    if (data) request.write(data);
    request.end();
  });
}
const wd = (method, path, body) => send(method, `/session/${session}${path}`, body);
const run = (script, ...args) => wd('POST', '/execute/sync', { script, args });
async function until(name, probe, seconds = 30) {
  const from = Date.now();
  let last = '';
  while (Date.now() - from < seconds * 1000) {
    try {
      const value = await probe();
      if (value) return { value, seconds: ((Date.now() - from) / 1000).toFixed(1) };
    } catch (error) { last = error.message; }
    await sleep(400);
  }
  throw new Error(`${name}: not within ${seconds}s ${last}`);
}

let recorder;
async function record(name) {
  recorder = spawn('xcrun', ['simctl', 'io', UDID, 'recordVideo', '--codec', 'h264', '--force', `out/${name}.mp4`], { stdio: 'ignore' });
  await sleep(2500);
}
async function stopRecording() {
  if (!recorder) return;
  const ended = new Promise((resolve) => recorder.once('exit', resolve));
  recorder.kill('SIGINT');
  await Promise.race([ended, sleep(15000)]);
  recorder = undefined;
}

/* The whole Mac goes offline, and the simulator with it. Only its own loopback stays, for the test driver. */
function cutNetwork() {
  writeFileSync('/tmp/cut.conf', 'set skip on lo0\nblock drop quick all\n');
  spawn('bash', ['-c', 'sleep 420; sudo pfctl -d'], { detached: true, stdio: 'ignore' }).unref();
  for (const args of [['-f', '/tmp/cut.conf'], ['-E'], ['-F', 'states']]) {
    try { execFileSync('sudo', ['pfctl', ...args], { stdio: 'ignore' }); } catch { /* checked below */ }
  }
}
const restoreNetwork = () => { try { execFileSync('sudo', ['pfctl', '-d'], { stdio: 'ignore' }); } catch { /* already off */ } };
const macOnline = () => {
  try { execFileSync('curl', ['-s', '-m', '6', '-o', '/dev/null', PHONE]); return true; } catch { return false; }
};

/** Close Safari for real, open the address again as a person would, and find its page. */
async function reopen(address) {
  await wd('POST', '/context', { name: 'NATIVE_APP' }).catch(() => {});
  try { simctl('terminate', UDID, SAFARI); } catch { /* it was not running */ }
  await sleep(1500);
  simctl('openurl', UDID, address);
  await until('Safari page', async () => {
    for (const name of (await wd('GET', '/contexts')).filter((context) => context.startsWith('WEBVIEW')).reverse()) {
      await wd('POST', '/context', { name });
      if ((await wd('GET', '/url')).startsWith(address)) return true;
    }
    return false;
  }, 60);
}

const HIDE = `
  if (!document.getElementById('check-hide')) {
    const style = document.createElement('style');
    style.id = 'check-hide';
    style.textContent = '.backup-card * { visibility: hidden !important }';
    document.head.append(style);
  }
  return true;`;
/** How large each wide picture is drawn compared with the box it stands in. */
const PICTURES = `
  return { step: document.querySelector('.stage')?.dataset.step, y: Math.round(scrollY), view: [innerWidth, innerHeight],
    pictures: [...document.querySelectorAll('.desk')].map((desk) => {
      const box = desk.getBoundingClientRect(), frame = desk.parentElement.getBoundingClientRect(), style = getComputedStyle(desk);
      return { scale: style.getPropertyValue('--desk').trim().slice(0, 60), transform: style.transform, drawn: [box.x, box.y, box.width, box.height].map(Math.round), frame: [frame.x, frame.y, frame.width, frame.height].map(Math.round) };
    }) };`;
const VISIBLE = `
  const node = document.querySelector(arguments[0]);
  if (!node) return null;
  const box = node.getBoundingClientRect();
  const view = window.visualViewport;
  return { top: Math.round(box.top), bottom: Math.round(box.bottom), screen: Math.round(view.height), wide: document.documentElement.scrollWidth - window.innerWidth, text: node.textContent.trim().slice(0, 80), disabled: Boolean(node.disabled) };`;

/** Touches the middle of an element at a point worked out here: the driver's own sum sometimes lands on the status bar, which scrolls the page to its top. */
async function touch(selector) {
  const at = await run('const b = document.querySelector(arguments[0]).getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }', selector);
  const context = await wd('GET', '/context');
  await wd('POST', '/context', { name: 'NATIVE_APP' });
  try {
    const view = Object.values(await wd('POST', '/element', { using: 'class name', value: 'XCUIElementTypeWebView' }))[0];
    const box = await wd('GET', `/element/${view}/rect`);
    const top = Number(process.env.TOP_INSET ?? 0) || await inset(box);
    const point = { x: Math.round(box.x + at.x), y: Math.round(box.y + top + at.y) };
    console.log(`touch ${selector}`, JSON.stringify({ at, box, top, point }));
    await wd('POST', '/execute/sync', { script: 'mobile: tap', args: [point] });
  } finally { await wd('POST', '/context', { name: context }); }
}
/** The web view may reach under the status bar while the page starts below it. */
async function inset(box) {
  if (box.y > 0) return 0;
  const bar = await wd('POST', '/execute/sync', { script: 'mobile: deviceScreenInfo', args: [] }).catch(() => null);
  return bar?.statusBarSize?.height ?? 0;
}

/** A real touch first; the script click only when the touch did nothing, and then the result says so. */
async function tap(selector, done) {
  await run('document.querySelector(arguments[0]).scrollIntoView({ block: "center" })', selector);
  await sleep(500);
  for (const answer of ['real touch', 'real touch, the second one']) {
    try {
      await touch(selector);
      await until('touch', done, 8);
      return answer;
    } catch { shot(`touch-missed-${selector.replace(/\W/g, '')}`); }
  }
  {
    await run('document.querySelector(arguments[0]).click()', selector);
    await until('click', done, 10);
    return 'script click, two touches did nothing';
  }
}
const code = () => run('return document.querySelector(".address-code strong")?.textContent.trim() ?? null');
const qr = () => run('const q = document.querySelector(".registration-qr, .registration-qr img"); const image = q?.tagName === "IMG" ? q : q?.querySelector("img"); return image ? { width: Math.round(image.getBoundingClientRect().width), pixels: image.naturalWidth } : null');

const appium = spawn('npx', ['appium', '--address', '127.0.0.1', '--port', '4723', '--log-level', 'error'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true });
let failed = false;
try {
  await until('Appium', async () => (await send('GET', '/status'))?.ready, 90);
  const capabilities = { alwaysMatch: {
    platformName: 'iOS', browserName: 'Safari', 'appium:automationName': 'XCUITest', 'appium:udid': UDID, 'appium:noReset': true,
    'appium:newCommandTimeout': 900, 'appium:wdaLaunchTimeout': 900000, 'appium:wdaConnectionTimeout': 900000, 'appium:simulatorStartupTimeout': 300000,
    'appium:webviewConnectTimeout': 90000, 'appium:derivedDataPath': `${process.cwd()}/wda`, 'appium:usePrebuiltWDA': process.env.WDA_BUILT === 'true',
  } };
  /* Safari on a freshly started simulator is sometimes slow to answer the first time. */
  const created = await send('POST', '/session', { capabilities }).catch((error) => { console.log(`again: ${error.message}`); return send('POST', '/session', { capabilities }); });
  session = created.sessionId;
  note('Safari starts', true, await run('return navigator.userAgent'));

  await wd('POST', '/url', { url: PHONE });
  await until('Safari opens a page', () => run('return location.href.startsWith("http") && document.readyState === "complete"'), 180);
  for (const [name, path] of [['home', '/'], ['app', '/org.html']]) {
    await wd('POST', '/url', { url: `${SITE_URL}${path}` });
    await sleep(4000);
    const size = await run('return { height: document.documentElement.scrollHeight, view: window.innerHeight, wide: document.documentElement.scrollWidth - window.innerWidth }');
    note(`${name} fits the width`, size.wide <= 0, JSON.stringify(size));
    const screens = Math.min(8, Math.ceil(size.height / size.view));
    for (let index = 0; index < screens; index += 1) {
      await run('window.scrollTo(0, arguments[0])', index * size.view);
      await sleep(3500);
      shot(`8-${name}-${index + 1}`);
      if (name === 'home') console.log(JSON.stringify(await run(PICTURES)));
    }
  }

  await record('1-first-visit');
  await wd('POST', '/url', { url: PHONE });
  const first = await until('ready offline', () => run('return document.querySelector(".ready")?.textContent.trim() || null'), 150);
  note('Page says it is ready offline', true, `${first.value} (${first.seconds}s)`);
  shot('1-ready');
  const welcome = await run(VISIBLE, '.primary');
  note('First button is on screen', welcome.bottom <= welcome.screen && welcome.wide <= 0, JSON.stringify(welcome));
  await stopRecording();

  cutNetwork();
  note('The Mac has no internet', !macOnline());

  await record('2-no-internet');
  await reopen(PHONE);
  const cold = await until('page without internet', () => run('return document.querySelector(".primary")?.textContent.trim() || null'), 40);
  note('Safari closed, reopened with no internet: page is there', true, `${cold.value} (${cold.seconds}s)`);
  const outside = await wd('POST', '/execute/async', { script: 'const done = arguments[arguments.length - 1]; fetch("https://horizon-testnet.stellar.org/", { cache: "no-store" }).then(() => done("reached"), () => done("no connection")); setTimeout(() => done("no answer"), 8000);', args: [] });
  note('Nothing outside can be reached from the page', outside !== 'reached', outside);
  shot('2-reopened-no-internet');
  await run(HIDE);
  const how = await tap('.primary', () => run('return Boolean(document.querySelector(".backup-card"))'));
  note('Key created with no internet', true, how);
  const words = await run('return document.querySelectorAll(".backup-words li").length');
  note('Backup card has its words', words === 12 || words === 24, String(words));
  shot('3-backup-hidden');
  await stopRecording();

  /* Not recorded: the card is on screen until it is hidden again. */
  await reopen(PHONE);
  await until('backup step again', () => run('return Boolean(document.querySelector(".backup-card"))'), 40);
  await run(HIDE);
  const waiting = await run(VISIBLE, '.primary');
  note('Safari closed during the backup step: same step comes back', true, JSON.stringify(waiting));

  await record('3-registration');
  note('Backup confirmed', true, await tap('.confirm-check', () => run('return document.querySelector(".confirm-check input").checked && !document.querySelector(".primary").disabled')));
  shot('4-confirmed');
  note('Continue', true, await tap('.primary', async () => Boolean(await code())));
  await run('window.scrollTo(0, 0)');
  await sleep(800);
  const four = await code();
  const picture = await qr();
  note('Four digits and the QR are shown', /^\d{4}$/.test(four) && picture?.pixels > 0, `${four} ${JSON.stringify(picture)}`);
  shot('5-registration');

  await reopen(PHONE);
  const again = await until('code after reopening', code, 40);
  note('Safari closed again with no internet: same code', again.value === four, `${four} -> ${again.value}`);
  shot('6-registration-reopened');
  await stopRecording();

  restoreNetwork();
  await until('internet', macOnline, 60);
  await reopen(PHONE);
  const back = await until('code online', code, 40);
  note('Back online: same code', back.value === four, `${four} -> ${back.value}`);
  shot('7-back-online');

} catch (error) {
  failed = true;
  restoreNetwork();
  note('Stopped', false, String(error.message).slice(0, 400));
  try { if (session) { await run(HIDE); shot('stopped'); } } catch { /* no page to picture */ }
} finally {
  await stopRecording();
  restoreNetwork();
  try { process.kill(-appium.pid, 'SIGTERM'); } catch { /* gone */ }
}
process.exit(failed || steps.some((step) => !step.ok) ? 1 : 0);
