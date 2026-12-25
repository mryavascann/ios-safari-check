/**
 * One recording of two real programs side by side: Chrome on an Android Emulator that is in airplane mode, and a
 * desktop Chrome that is online. One mouse does everything that is seen. Nothing is cut or sped up here.
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const { SITE_URL, API } = process.env;
if (!SITE_URL) throw new Error('SITE_URL is needed');
const run = promisify(execFile);

/** Everything that belongs to the page. A new version of the site is followed here. */
const PAGE = {
  phone: '/recipient.html', desk: '/org.html',
  phoneReady: '.ready', create: '.primary', card: '.backup-card', cardPicture: '.backup-card.pictured', words: '.backup-words li', check: '.confirm-check', ticked: '.confirm-check input:checked', next: '.primary:not(:disabled)',
  code: '.address-code strong', qr: '.registration-qr', balance: '.account-balance',
  start: '#setup-start', setupRunning: '#setup', retry: '#setup-retry', scan: '#scan-start', camera: '.camera video',
  deskCode: '.ask-code .code', approve: '[id^="attest-"]', pay: '#send-selected', paid: '.paid-now', paidSum: '.paid-sum', paidLine: '.paid-on-phone',
};
const PHONE_URL = `${SITE_URL}${PAGE.phone}`;
const TYPED = PHONE_URL.replace(/^https:\/\//, '');
/** Messages end up in a public log: the site is never named there. */
const plain = (text) => [SITE_URL, TYPED, new URL(SITE_URL).host].reduce((all, name) => all.replaceAll(name, 'SITE'), String(text));
const CHROME = 'com.android.chrome';
const WIDTH = 520, HEIGHT = 1040;
const DESK = { x: 584, y: 0, width: 1336, height: 1080, scale: 1.3 };
const CAMERA = '/dev/shm/camera.y4m';

mkdirSync('out/debug', { recursive: true });
const result = { runUrl: process.env.RUN_URL, startedAt: new Date().toISOString(), phoneApi: API, events: [], airplane: [], card: [] };
const save = () => writeFileSync('out/result.json', JSON.stringify(result, null, 1));
const began = Date.now();
/** The log of this run is public, so it says what happened and never the code, the address or the transaction. */
const mark = (name, extra = {}) => {
  result.events.push({ name, at: Date.now() / 1000, ...extra });
  console.log(`${((Date.now() - began) / 1000).toFixed(1).padStart(6)}s ${name}`);
  save();
};

// ---------------------------------------------------------------- tools

const adb = async (...args) => (await run('adb', args, { encoding: 'utf8', maxBuffer: 1 << 26 })).stdout.trim();
const shell = (command) => adb('shell', command);
const debugShot = (name) => { try { execFileSync('import', ['-window', 'root', `out/debug/${name}.png`]); } catch { /* only for looking */ } };

async function until(name, probe, seconds = 30, every = 150) {
  const from = Date.now();
  let last = '';
  while (Date.now() - from < seconds * 1000) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) { last = error.message; }
    await sleep(every);
  }
  throw new Error(`${name}: not within ${seconds}s ${last}`);
}

/** A page of either Chrome, over its DevTools port. It is only asked questions; the mouse does the pressing. */
class Tab {
  static async open(port, address, seconds = 60) {
    const target = await until('page', async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json())
      .find((entry) => entry.type === 'page' && entry.url.startsWith(address)), seconds);
    return Tab.connect(`ws://127.0.0.1:${port}/devtools/page/${target.id}`, target.id);
  }
  static async connect(address, id) {
    const tab = new Tab();
    tab.id = id;
    tab.waiting = new Map();
    tab.socket = new WebSocket(address);
    await new Promise((resolve, reject) => {
      tab.socket.addEventListener('open', resolve, { once: true });
      tab.socket.addEventListener('error', () => reject(new Error('DevTools refused the connection')), { once: true });
    });
    tab.socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (message.method) tab.heard?.(message.method, message.params);
      tab.waiting.get(message.id)?.(message);
      tab.waiting.delete(message.id);
    });
    return tab;
  }
  next = 0;
  ask(method, params) {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error(`${method}: no answer`)); }, 15000);
      this.waiting.set(id, (message) => { clearTimeout(timer); message.error ? reject(new Error(message.error.message)) : resolve(message.result); });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const { result: value, exceptionDetails } = await this.ask('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return value.value;
  }
  text(selector) { return this.eval(`document.querySelector(${JSON.stringify(selector)})?.textContent.trim() || null`); }
  has(selector) { return this.eval(`Boolean(document.querySelector(${JSON.stringify(selector)}))`); }
  box(selector) {
    return this.eval(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node) return null;
      const b = node.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height, inner: innerHeight, wide: innerWidth, dpr: devicePixelRatio, scroll: scrollY, page: document.documentElement.scrollHeight }; })()`);
  }
  close() { this.socket.close(); }
  /** Keeps every request that failed or was refused, so that a stopped step can be explained. For the result file only, not for the log. */
  async noteFailures(list) {
    const asked = new Map();
    this.heard = (method, params) => {
      if (method === 'Network.requestWillBeSent') asked.set(params.requestId, { url: params.request.url, method: params.request.method, call: /"method":"(\w+)"/.exec(params.request.postData ?? '')?.[1], from: Date.now() / 1000 });
      const what = asked.get(params?.requestId);
      if (method === 'Network.loadingFailed') list.push({ at: Date.now() / 1000, ...what, error: params.errorText, canceled: params.canceled, blocked: params.blockedReason, cors: params.corsErrorStatus?.corsError });
      if (method === 'Network.responseReceived' && params.response.status >= 400) list.push({ at: Date.now() / 1000, ...what, status: params.response.status });
    };
    await this.ask('Network.enable', {});
  }
}

// ---------------------------------------------------------------- the mouse

const mouse = { x: 1300, y: 900 };
const xdo = (...args) => run('xdotool', args.map(String));
const ease = (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);
function path(x, y, ms) {
  const steps = Math.max(2, Math.round(ms / 16));
  const from = { ...mouse };
  const words = [];
  for (let step = 1; step <= steps; step += 1) {
    const at = ease(step / steps);
    words.push('mousemove', Math.round(from.x + (x - from.x) * at), Math.round(from.y + (y - from.y) * at), 'sleep', '0.014');
  }
  Object.assign(mouse, { x, y });
  return words;
}
const glide = (x, y, ms = 550) => xdo(...path(x, y, ms));
const press = async (hold = 170) => { await sleep(120); await xdo('mousedown', 1, 'sleep', hold / 1000, 'mouseup', 1); };
async function drag(from, to, ms) {
  await glide(from.x, from.y, 400);
  await sleep(80);
  await xdo('mousedown', 1, 'sleep', '0.05', ...path(to.x, to.y, ms), 'sleep', '0.09', 'mouseup', 1);
}

// ---------------------------------------------------------------- the phone's window

/** Where a window's own picture starts, which is under its title bar. */
async function place(id) {
  const text = (await run('xwininfo', ['-id', id])).stdout;
  const number = (name) => Number(text.match(new RegExp(`${name}:\\s+(-?\\d+)`))[1]);
  return { x: number('Absolute upper-left X'), y: number('Absolute upper-left Y'), width: number('Width'), height: number('Height') };
}
let screen = { x: 0, y: 24, scale: 1 };
const onScreen = (px, py) => ({ x: Math.round(screen.x + px * screen.scale), y: Math.round(screen.y + py * screen.scale) });
async function phoneWindow() {
  const id = await until('emulator window', async () => (await run('xdotool', ['search', '--onlyvisible', '--name', '^Android Emulator'])).stdout.trim().split('\n')[0], 120);
  /* The emulator says that it runs inside a virtual machine; that message would stand in front of the phone. */
  for (let turn = 0; turn < 10 && /Nested Virtualization/.test((await run('wmctrl', ['-l'])).stdout); turn += 1) {
    await run('wmctrl', ['-c', 'Nested Virtualization']).catch(() => {});
    await sleep(700);
  }
  await xdo('windowsize', id, WIDTH, HEIGHT);
  await sleep(800);
  await xdo('windowmove', id, 1, 20);
  await sleep(1200);
  const shown = await place(id);
  if (shown.y < 16) { await xdo('windowmove', id, 1, 40 - shown.y); await sleep(1000); Object.assign(shown, await place(id)); }
  /* The emulator's row of side buttons is not used and is sometimes drawn only in part: it waits outside the picture. */
  const bar = await run('xdotool', ['search', '--onlyvisible', '--name', '^Emulator$']).then(({ stdout }) => stdout.trim().split('\n')).catch(() => []);
  for (const one of bar) await xdo('windowmove', one, 2150, 60).catch(() => {});
  await sleep(600);
  Object.assign(shown, await place(id));
  screen = { x: shown.x, y: shown.y, scale: shown.width / WIDTH };
  result.phoneWindow = { ...screen, width: shown.width, height: shown.height };
  console.log('phone window', JSON.stringify(result.phoneWindow));
  writeFileSync('out/debug/windows.txt', (await run('wmctrl', ['-lG'])).stdout);
}
const touchAt = async (px, py, ms) => { const at = onScreen(px, py); await glide(at.x, at.y, ms); await press(); };
const swipe = (x1, y1, x2, y2, ms) => drag(onScreen(x1, y1), onScreen(x2, y2), ms);

/** The emulator sometimes misses the end of a press, and the next one would then count as a second finger. */
async function letGo() {
  for (let turn = 0; turn < 6; turn += 1) {
    if (/no displays touched/.test(await shell('dumpsys input | grep -i "TouchStates"'))) return turn;
    await touchAt(400, 440);
    await sleep(500);
  }
  return 'unknown';
}
/** After a touch or a swipe: asks the phone itself whether the finger is up, and ends the press where the mouse stands if not. */
async function lifted() {
  for (let turn = 0; turn < 4; turn += 1) {
    if (/no displays touched/.test(await shell('dumpsys input | grep -i "TouchStates"'))) return;
    result.fingersHeld = (result.fingersHeld ?? 0) + 1;
    await xdo('mousedown', 1, 'sleep', '0.06', 'mouseup', 1);
    await sleep(100);
  }
}
const shadeIsOpen = async () => /NotificationShade/.test(await shell('dumpsys window | grep mCurrentFocus'));
/** Pulls the quick settings down from the top edge, again if the phone did not take it. */
async function openShade() {
  for (let turn = 1; turn <= 4; turn += 1) {
    await swipe(260, 6, 260, 620, 420);
    try { await until('quick settings', shadeIsOpen, 2, 100); return turn; } catch { debugShot(`shade-${turn}`); }
  }
  throw new Error('the quick settings did not open');
}
/**
 * The focus already leaves the quick settings while they are still being pushed up, so it does not prove that they are gone:
 * a missed finger-up left them half open over the page once. The finger is lifted first, and then the phone's picture decides.
 */
async function closeShade(expected) {
  for (let turn = 1; turn <= 3; turn += 1) {
    await swipe(260, 900, 260, 250, 350);
    await lifted();
    try {
      await until('quick settings closed', async () => !(await shadeIsOpen()), 2, 100);
      if (expected) await until('the page is in sight again', () => phoneShows(expected), 6, 200);
      return turn;
    } catch { debugShot(`shade-still-${turn}`); }
  }
  /* The phone's own command closes them as well; the result says that it was needed. */
  await shell('cmd statusbar collapse');
  result.shadeClosedByCommand = true;
  if (expected) await until('the page is in sight again', () => phoneShows(expected), 8, 200);
  return 'command';
}
/** What a reader sees on the phone's glass: the recorded picture itself, read as text. The page is not asked. */
async function phoneShows(pattern) {
  const { x, y, width, height } = result.phoneWindow;
  const file = '/dev/shm/glass.png';
  await run('import', ['-window', 'root', '-crop', `${width}x${height}+${x}+${y}`, '+repage', '-resize', '200%', file]);
  const text = (await run('tesseract', [file, '-', '--psm', '11'])).stdout;
  return pattern.test(text) && !/Airplane mode|Do Not Disturb/i.test(text);
}

/** The middle of something the phone's own accessibility tree names. Only used before the recording. */
async function named(name, pattern, seconds = 90) {
  return until(name, async () => {
    await shell('uiautomator dump /data/local/tmp/ui.xml > /dev/null 2>&1');
    const tree = await adb('exec-out', 'cat', '/data/local/tmp/ui.xml');
    writeFileSync(`out/debug/ui-${name.replace(/\W+/g, '-')}.xml`, tree);
    const node = tree.match(/<node [^>]*>/g)?.find((entry) => pattern.test(entry));
    const box = node?.match(/bounds="\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]"/)?.slice(1).map(Number);
    return box && { x: (box[0] + box[2]) / 2, y: (box[1] + box[3]) / 2, box };
  }, seconds, 1500);
}

/** Where the page ends above the phone's own buttons. The browser's bar at the top comes and goes; this edge stays. */
let pageFoot = 0;
const toPhone = (at) => ({ x: (at.x + at.w / 2) * at.dpr, y: pageFoot - (at.inner - at.y - at.h / 2) * at.dpr });

async function still(tab, selector) {
  let before;
  return until('the page stands still', async () => {
    const now = await tab.box(selector);
    const same = now && before && Math.abs(now.y - before.y) < 0.5 && now.inner === before.inner;
    before = now;
    return same && now;
  }, 12, 220);
}
/** Brings something into the free part of the phone's screen the way a thumb does. */
async function bringIntoView(tab, selector) {
  for (let turn = 0; turn < 8; turn += 1) {
    const at = await still(tab, selector);
    const over = at.y + at.h - at.inner;
    const down = over > 4 && at.scroll + at.inner < at.page - 2, up = at.y < 0 && at.scroll > 2;
    if (!down && !up) return at;
    const by = Math.min(430, Math.max(90, Math.abs(down ? over : at.y - 40) * at.dpr + 30)) * (down ? 1 : -1);
    const from = by > 0 ? 800 : 380;
    await swipe(400, from, 400, from - by, 420);
    await lifted();
  }
  throw new Error(`${selector} did not come into view`);
}
async function touch(tab, selector, done, name, patience = 3) {
  for (let turn = 1; turn <= 3; turn += 1) {
    const to = toPhone(await bringIntoView(tab, selector));
    await touchAt(to.x, to.y);
    const pressed = Date.now() / 1000;
    await lifted();
    try {
      const value = await until(name, done, turn === 3 ? 20 : patience, 80);
      mark(name, { pressed, touches: turn });
      return value;
    } catch (error) {
      debugShot(`missed-${name.replace(/\W+/g, '-')}-${turn}`);
      if (turn === 3) throw error;
    }
  }
}

/** The desktop page: the same mouse, at the place the page says the button is. */
async function click(tab, selector) {
  const at = await still(tab, selector);
  const frame = await tab.eval('({ x: screenX, y: screenY, bar: outerHeight - innerHeight, side: (outerWidth - innerWidth) / 2 })');
  if (at.y < 0 || at.y + at.h > at.inner) {
    await xdo('mousemove', DESK.x + 700, 700);
    Object.assign(mouse, { x: DESK.x + 700, y: 700 });
    for (let turn = 0; turn < 12; turn += 1) {
      const now = await tab.box(selector);
      if (now.y >= 0 && now.y + now.h <= now.inner) break;
      await xdo('click', now.y < 0 ? 4 : 5);
      await sleep(120);
    }
    return click(tab, selector);
  }
  /* The window's own numbers are in the page's units; its screen place is known. */
  const scale = at.dpr;
  await glide(DESK.x + (frame.side + at.x + at.w / 2) * scale, DESK.y + (frame.bar + at.y + at.h / 2) * scale, 700);
  await press(90);
  return Date.now() / 1000;
}

async function clickUntil(tab, selector, done, seconds = 8) {
  for (let turn = 1; ; turn += 1) {
    const pressed = await click(tab, selector);
    try {
      await until(selector, done, seconds, 80);
      return { pressed, clicks: turn };
    } catch (error) {
      debugShot(`missed-click-${turn}`);
      if (turn === 3) throw error;
    }
  }
}

// ---------------------------------------------------------------- the camera

/** What the desktop's camera sees: the phone's own screen, as it is at this moment, held up in front of it. */
async function holdUpPhone(picture, qr) {
  const scale = 1.12;
  const top = Math.round(360 - (qr.y + qr.h / 2) * scale);
  await run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=0x26221f:s=1280x720:r=15:d=20', '-loop', '1', '-framerate', '15', '-i', picture,
    '-filter_complex', `[1]scale=iw*${scale}:-1:flags=lanczos,format=yuv420p[p];[0][p]overlay=x=(W-w)/2:y='${top}+max(0,1-t/2.4)*max(0,1-t/2.4)*760':shortest=1:eval=frame,format=yuv420p[v]`,
    '-map', '[v]', '-t', '20', '-f', 'yuv4mpegpipe', `${CAMERA}.new`]);
  await run('mv', [`${CAMERA}.new`, CAMERA]);
}

// ---------------------------------------------------------------- the recording

let recorder;
async function startRecording() {
  const log = openSync('out/ffmpeg.log', 'w');
  recorder = spawn('ffmpeg', ['-y', '-use_wallclock_as_timestamps', '1', '-f', 'x11grab', '-thread_queue_size', '256', '-framerate', '30', '-video_size', '1920x1080', '-draw_mouse', '1', '-i', `${process.env.DISPLAY}+0,0`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '14', '-pix_fmt', 'yuv420p', '-g', '60', '-r', '30', '-movflags', '+faststart', 'out/ham.mp4'], { stdio: ['pipe', log, log] });
  result.recordedFrom = await until('recorder', () => {
    const start = Number(readFileSync('out/ffmpeg.log', 'utf8').match(/start: ([\d.]+)/)?.[1]);
    return start > 1e9 ? start : 0;
  }, 20, 50);
  mark('recording');
}
async function stopRecording() {
  if (!recorder) return;
  mark('end of recording');
  const ended = new Promise((resolve) => recorder.once('exit', resolve));
  recorder.stdin.write('q');
  await Promise.race([ended, sleep(60000)]);
  recorder = undefined;
}

// ---------------------------------------------------------------- before the recording

const children = [];
function start(name, command, args) {
  const log = openSync(`out/${name}.log`, 'w');
  const child = spawn(command, args, { stdio: ['ignore', log, log] });
  children.push(child);
  return child;
}

const startPhone = () => start('emulator', 'emulator', ['-avd', 'phone', '-gpu', 'swiftshader_indirect', '-no-audio', '-no-boot-anim', '-no-snapshot', '-no-metrics', '-accel', 'on']);

async function preparePhone() {
  await adb('wait-for-device');
  await until('Android', async () => (await shell('getprop sys.boot_completed')) === '1', 420, 2000);
  mark('Android has started');
  await adb('root').catch(() => {});
  await sleep(3000);
  await adb('wait-for-device');
  for (const command of [
    'settings put system show_touches 1', 'settings put system screen_off_timeout 2147483647', 'svc power stayon true',
    'settings put global hide_error_dialogs 1', 'settings put secure show_ime_with_hard_keyboard 0', 'settings put secure stylus_handwriting_enabled 0', 'setprop persist.adb.notify 0',
    'cmd statusbar set-tiles airplane,internet,flashlight,dnd,rotation,battery',
    `pm grant ${CHROME} android.permission.POST_NOTIFICATIONS`, `am set-debug-app --persistent ${CHROME}`,
    `echo "chrome --disable-fre --no-first-run --no-default-browser-check" > /data/local/tmp/chrome-command-line; chmod 644 /data/local/tmp/chrome-command-line`,
    'cmd uimode night no', 'input keyevent KEYCODE_WAKEUP', 'wm dismiss-keyguard',
  ]) await shell(command).catch((error) => console.log(plain(`skipped: ${error.message.split('\n')[0]}`)));
  result.android = { release: await shell('getprop ro.build.version.release'), api: await shell('getprop ro.build.version.sdk'), model: await shell('getprop ro.product.model'), build: await shell('getprop ro.build.fingerprint'), emulator: await shell('getprop ro.boot.qemu') };
  result.phoneChrome = (await shell(`dumpsys package ${CHROME} | grep -m1 versionName`)).split('=')[1];
  await phoneWindow();
  debugShot('01-phone');

  await adb('forward', 'tcp:9333', 'localabstract:chrome_devtools_remote');
  await shell(`am start -a android.intent.action.VIEW -d '${PHONE_URL}' ${CHROME}`);
  const tab = await Tab.open(9333, PHONE_URL, 120);
  const ready = await until('the phone page is saved', async () => { const text = await tab.text(PAGE.phoneReady); return text && /ready offline/i.test(text) && text; }, 240, 1000);
  mark('first visit, with internet', { text: ready });
  result.phoneAgent = await tab.eval('navigator.userAgent');
  await sleep(2000);
  debugShot('02-ready');
  const web = await named('web page', /class="android.webkit.WebView"/);
  const inner = await tab.eval('({ h: innerHeight, dpr: devicePixelRatio, w: innerWidth })');
  pageFoot = Math.round(web.box[1] + inner.h * inner.dpr);
  /* A press on the title, which does nothing, shows whether the mouse lands where the page thinks it does. */
  await tab.eval('addEventListener("pointerdown", (event) => { window.landed = { x: event.clientX, y: event.clientY, type: event.pointerType }; }, { once: true })');
  const title = await tab.box('h1');
  const at = toPhone(title);
  await touchAt(at.x, at.y);
  const landed = await until('a touch arrives', () => tab.eval('window.landed'), 15).catch(() => null);
  result.touchTest = { web: web.box, inner, pageFoot, wanted: { x: title.x + title.w / 2, y: title.y + title.h / 2 }, landed };
  console.log('touch test', JSON.stringify(result.touchTest));
  if (landed) {
    screen.x += Math.round((title.x + title.w / 2 - landed.x) * inner.dpr);
    screen.y += Math.round((title.y + title.h / 2 - landed.y) * inner.dpr);
    Object.assign(result.phoneWindow, screen);
  }
  tab.close();
  await fetch(`http://127.0.0.1:9333/json/close/${tab.id}`);
  await sleep(1500);
  await shell(`am force-stop ${CHROME}`);
  mark('tab closed, browser stopped');

  /* Where things stand on this phone. */
  await shell('input keyevent KEYCODE_HOME');
  await sleep(2500);
  const places = { icon: await named('Chrome icon', /(text|content-desc)="Chrome"/) };
  debugShot('03-home');
  await openShade();
  await sleep(2000);
  places.airplane = await named('Airplane tile', /content-desc="Airplane mode[^"]*"/i).catch(() => named('Airplane tile by text', /text="Airplane mode"/i));
  debugShot('04-shade');
  await shell('cmd statusbar collapse');
  /* Without internet from here, so that the browser has no search suggestions to keep for later. */
  await shell('cmd connectivity airplane-mode enable');
  await sleep(1500);
  await touchAt(places.icon.x, places.icon.y);
  places.address = await named('address field', /resource-id="com.android.chrome:id\/(search_box_text|url_bar)"/);
  debugShot('05-new-tab');
  /* The phone's keyboard greets whoever types for the first time. That happens now. */
  for (let turn = 1; turn <= 3; turn += 1) {
    await touchAt(places.address.x, places.address.y);
    await sleep(1500);
    await run('xdotool', ['type', '--delay', '55', 'ww']);
    await sleep(4000);
    debugShot(`06-typing-${turn}`);
    const greeting = await named('keyboard greeting', /text="(Cancel|Got it|No thanks|Not now)"/, 4).catch(() => null);
    if (!greeting) break;
    await touchAt(greeting.x, greeting.y);
    await sleep(1500);
    await shell(`am force-stop ${CHROME}`);
    await touchAt(places.icon.x, places.icon.y);
    await sleep(5000);
  }
  await shell(`am force-stop ${CHROME}`);
  await shell('input keyevent KEYCODE_HOME');
  await shell('cmd connectivity airplane-mode disable');
  await until('the phone is online again', async () => !/none/.test(await shell('dumpsys connectivity | grep -m1 "Active default network"')), 60, 1000);
  await sleep(2000);
  result.fingersLiftedAfter = await letGo();
  result.places = places;
  save();
  return places;
}

let browser;
async function openDesk() {
  await run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=0x26221f:s=1280x720:r=15:d=2', '-pix_fmt', 'yuv420p', '-f', 'yuv4mpegpipe', CAMERA]);
  start('chrome', 'google-chrome', ['--remote-debugging-port=9222', '--user-data-dir=/tmp/desk', `--window-position=${DESK.x},${DESK.y}`, `--window-size=${Math.round(DESK.width / DESK.scale)},${Math.round(DESK.height / DESK.scale)}`,
    `--force-device-scale-factor=${DESK.scale}`, '--no-first-run', '--no-default-browser-check', '--password-store=basic', '--lang=en-US', '--disable-features=Translate',
    '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${CAMERA}`, `${SITE_URL}${PAGE.desk}`]);
  const desk = await Tab.open(9222, `${SITE_URL}${PAGE.desk}`, 60);
  result.deskChrome = await desk.eval('navigator.userAgent');
  await desk.noteFailures(result.deskRequestsThatFailed = []);
  const id = await until('desktop window', async () => (await run('xdotool', ['search', '--onlyvisible', '--class', 'google-chrome'])).stdout.trim().split('\n').at(-1), 30);
  await run('wmctrl', ['-i', '-r', `0x${Number(id).toString(16)}`, '-b', 'remove,maximized_vert,maximized_horz']).catch(() => {});
  await xdo('windowsize', id, DESK.width, DESK.height);
  await xdo('windowmove', id, DESK.x, DESK.y);
  await sleep(1000);
  const shown = await place(id);
  Object.assign(DESK, { x: shown.x, y: shown.y });
  result.deskWindow = { ...shown, page: await desk.eval('({ screenX, screenY, outerWidth, outerHeight, innerWidth, innerHeight, dpr: devicePixelRatio })') };
  console.log('desktop window', JSON.stringify(result.deskWindow));
  /* The camera was allowed for this site before; the recording does not show that question. */
  const { webSocketDebuggerUrl } = await (await fetch('http://127.0.0.1:9222/json/version')).json();
  browser = await Tab.connect(webSocketDebuggerUrl);
  await browser.ask('Browser.grantPermissions', { origin: new URL(await desk.eval('location.origin')).origin, permissions: ['videoCapture'] });
  await until('Start', () => desk.has(PAGE.start), 40);
  await sleep(2500);
  if (await desk.eval('(outerHeight - innerHeight) * devicePixelRatio') > 150) {
    await glide(DESK.x + DESK.width - 43, DESK.y + 149);
    await press(90);
    await sleep(1000);
  }
  debugShot('10-desk');
  await clickUntil(desk, PAGE.start, async () => !(await desk.has(PAGE.start)));
  return desk;
}
async function organisationReady(desk) {
  /* The test organisation is made on the test network. A step that stops is started again, as the page offers. */
  await until('the test organisation', async () => {
    if (await desk.has(PAGE.retry)) { await click(desk, PAGE.retry); await sleep(3000); return false; }
    return desk.eval(`(() => { const key = Object.keys(localStorage).find((name) => name.endsWith('-org/v1')); const state = key && JSON.parse(localStorage.getItem(key));
      return Object.keys(state?.setup?.txs ?? {}).length >= 5 && !document.querySelector(${JSON.stringify(PAGE.setupRunning)}); })()`);
  }, 480, 1500);
  mark('the organisation is set up');
  await sleep(1000);
  debugShot('11-desk-ready');
}

/** The phone says itself, once a second and through the whole recording, whether airplane mode is on. */
function watchAirplane() {
  const child = spawn('adb', ['shell', 'while true; do echo "$(date +%s) $(settings get global airplane_mode_on) $(settings get global wifi_on)"; sleep 1; done']);
  children.push(child);
  child.stdout.on('data', (data) => {
    for (const line of String(data).trim().split('\n')) {
      const [phoneClock, airplane, wifi] = line.trim().split(' ').map(Number);
      result.airplane.push({ at: Date.now() / 1000, phoneClock, airplane, wifi });
    }
  });
}
let watchingCard = false;
/** Where the private card is on the phone's screen, about ten times a second, so that it can be hidden afterwards. */
async function watchCard(tab) {
  watchingCard = true;
  while (watchingCard) {
    const from = Date.now();
    const at = await tab.box(PAGE.card).catch(() => undefined);
    const foot = at ? { left: at.x * at.dpr, right: (at.x + at.w) * at.dpr, top: pageFoot - (at.inner - at.y) * at.dpr, bottom: pageFoot - (at.inner - at.y - at.h) * at.dpr } : null;
    result.card.push({ at: (from + Date.now()) / 2000, box: at === undefined ? 'unknown' : foot });
    await sleep(70);
  }
}

// ---------------------------------------------------------------- the recording, step by step

async function film(places, desk) {
  await glide(900, 980, 300);
  await startRecording();
  watchAirplane();
  await sleep(1800);

  // 1. Airplane mode, from the phone's own quick settings.
  await openShade();
  await sleep(900);
  await touchAt(places.airplane.x, places.airplane.y);
  await until('airplane mode', async () => (await shell('settings get global airplane_mode_on')) === '1', 6).catch(async () => {
    await touchAt(places.airplane.x, places.airplane.y);
    await until('airplane mode', async () => (await shell('settings get global airplane_mode_on')) === '1', 10);
  });
  mark('airplane mode on', { how: 'tile in quick settings' });
  await sleep(1300);
  await closeShade();
  await sleep(600);
  result.offline = {
    at: Date.now() / 1000, airplane: await shell('cmd connectivity airplane-mode'),
    network: await shell('dumpsys connectivity | grep -m1 "Active default network"'), ping: await shell('ping -c 1 -W 2 1.1.1.1 2>&1 | tail -1').catch((error) => String(error.stdout ?? error.message).slice(0, 200)),
  };

  // 2. The page again, with nothing to load it from but the phone.
  await touchAt(places.icon.x, places.icon.y);
  await until('the browser is open', async () => (await shell('dumpsys window | grep mCurrentFocus')).includes(CHROME), 20);
  await sleep(1500);
  await touchAt(places.address.x, places.address.y);
  await sleep(1300);
  await run('xdotool', ['type', '--delay', '55', TYPED]);
  await sleep(500);
  await xdo('key', 'Return');
  mark('address entered');
  const phone = await Tab.open(9333, PHONE_URL, 40);
  await until('the page without internet', () => phone.has(PAGE.create), 40);
  mark('page opened in airplane mode', { online: await phone.eval('navigator.onLine') });
  result.outside = await phone.eval('fetch("https://horizon-testnet.stellar.org/", { cache: "no-store", signal: AbortSignal.timeout(4000) }).then(() => "reached", (error) => error.name)');
  await sleep(1500);

  const watching = watchCard(phone);
  mark('card may appear from here');
  await touch(phone, PAGE.create, () => phone.has(PAGE.card), 'key created');
  await until('card drawn', () => phone.has(PAGE.cardPicture), 15).catch(() => {});
  /* A throwaway test key. Its words are kept so that the finished video can be searched for them. */
  result.privateWords = await phone.eval(`(() => { const card = document.querySelector(${JSON.stringify(PAGE.card)}); const words = [...card.querySelectorAll(${JSON.stringify(PAGE.words)})].map((node) => node.textContent.trim().toLowerCase());
    const copy = document.body.cloneNode(true); copy.querySelector(${JSON.stringify(PAGE.card)}).remove(); copy.querySelectorAll('script, style').forEach((node) => node.remove());
    const outside = new Set(copy.textContent.toLowerCase().split(/[^a-z]+/)); return words.map((word) => ({ word, alsoOnThePage: outside.has(word) })); })()`);
  await sleep(2600);
  await touch(phone, PAGE.check, () => phone.has(PAGE.ticked), 'backup confirmed', 1);
  await sleep(500);
  const code = await touch(phone, PAGE.next, () => phone.text(PAGE.code), 'registration shown');
  result.phoneCode = code;
  await until('QR drawn', () => phone.eval(`(() => { const image = document.querySelector(${JSON.stringify(PAGE.qr)}); return image?.complete && image.naturalWidth > 0 && !document.querySelector(${JSON.stringify(PAGE.card)}); })()`), 10);
  mark('card is gone');
  await sleep(700);
  watchingCard = false;
  await watching;
  const qr = await still(phone, PAGE.qr);
  result.qr = qr;
  if (qr.y + qr.h > qr.inner) await bringIntoView(phone, PAGE.qr);
  await sleep(900);

  // 3. The desktop's camera is given what is on the phone's screen now.
  const at = await still(phone, PAGE.qr);
  const { stdout: picture } = await run('adb', ['exec-out', 'screencap', '-p'], { encoding: 'buffer', maxBuffer: 1 << 26 });
  writeFileSync('out/kamera-goruntusu.png', picture);
  mark('screenshot for the camera', { sha256: createHash('sha256').update(picture).digest('hex') });
  const middle = toPhone(at);
  await holdUpPhone('out/kamera-goruntusu.png', { y: middle.y - (at.h * at.dpr) / 2, h: at.h * at.dpr });
  mark('scan pressed', await clickUntil(desk, PAGE.scan, async () => await desk.has(PAGE.camera) || await desk.has(PAGE.deskCode)));
  await until('camera picture', () => desk.eval(`document.querySelector(${JSON.stringify(PAGE.camera)})?.videoWidth > 0`), 15, 60).then(() => mark('camera on')).catch(() => {});
  const seen = await until('the code on the desktop', () => desk.text(PAGE.deskCode), 40, 100);
  result.deskCode = seen;
  mark('code read by the camera', { same: seen === code });
  if (seen !== code) throw new Error('the two codes differ');
  await sleep(2600);

  // 4. Approve and pay, while the phone is still in airplane mode.
  mark('approved', await clickUntil(desk, PAGE.approve, () => desk.eval(`(() => { const node = document.querySelector(${JSON.stringify(PAGE.pay)}); return node && !node.disabled; })()`)));
  await sleep(1600);
  result.beforePayment = { at: Date.now() / 1000, airplane: await shell('settings get global airplane_mode_on'), command: 'adb shell settings get global airplane_mode_on' };
  /* One payment only: pressed again only if the page did not take the first press at all. */
  mark('pay pressed', await clickUntil(desk, PAGE.pay, () => desk.eval(`(() => { const node = document.querySelector(${JSON.stringify(PAGE.pay)}); return !node || node.disabled; })()`)));
  let refused = null;
  await until('paid', async () => (await desk.has(PAGE.paid)) || (refused = await desk.eval(`/Transaction \\d+ of \\d+ failed:[^.]*\\.[^.]*\\./.exec(document.body.innerText)?.[0] ?? null`)), 120, 100);
  if (refused) { await sleep(1500); result.paymentRefused = refused; throw new Error('the page says that the payment did not go through'); }
  result.atPayment = { at: Date.now() / 1000, airplane: await shell('settings get global airplane_mode_on'), command: 'adb shell settings get global airplane_mode_on' };
  result.paid = { title: await desk.text(PAGE.paid), sum: await desk.text(PAGE.paidSum), line: await desk.text(PAGE.paidLine) };
  mark('paid');
  result.payment = await desk.eval(`(() => { const key = Object.keys(localStorage).find((name) => name.endsWith('-org/v1')); const state = JSON.parse(localStorage.getItem(key));
    return { contract: state.setup.contractId, people: state.registrations.map(({ recipient, addressCode, status, source, ref, payments }) => ({ recipient, addressCode, status, source, ref, payments })) }; })()`);
  result.phoneWhilePaid = { balance: await phone.text(PAGE.balance), code: await phone.text(PAGE.code), online: await phone.eval('navigator.onLine') };
  await sleep(2600);

  // 5. Back online: the money shows itself.
  await openShade();
  await sleep(900);
  await touchAt(places.airplane.x, places.airplane.y);
  await until('airplane mode off', async () => (await shell('settings get global airplane_mode_on')) === '0', 6).catch(async () => {
    await touchAt(places.airplane.x, places.airplane.y);
    await until('airplane mode off', async () => (await shell('settings get global airplane_mode_on')) === '0', 10);
  });
  mark('airplane mode off');
  await sleep(700);
  await closeShade(/English|Your account/i);
  await glide(900, 980, 700);
  result.balance = await until('balance on the phone', () => phone.text(PAGE.balance), 90, 150);
  await bringIntoView(phone, PAGE.balance);
  const sum = result.balance.match(/\d+\.\d\d/)[0];
  await until('balance in the picture of the phone', () => phoneShows(new RegExp(sum.replace('.', '[.,]'))), 25, 200);
  result.balanceReadInPicture = sum;
  mark('balance on the phone');
  await sleep(5500);
  if (!(await phoneShows(new RegExp(sum.replace('.', '[.,]'))))) throw new Error('the balance did not stay in sight');
  await stopRecording();
  debugShot('20-end');
}

let failed = false;
try {
  startPhone();
  const desk = await openDesk();
  const places = await preparePhone();
  await organisationReady(desk);
  await film(places, desk);
} catch (error) {
  failed = true;
  result.stopped = plain(error.stack ?? error);
  console.log(result.stopped);
  debugShot('stopped');
  await adb('exec-out', 'uiautomator', 'dump', '/dev/tty').then((tree) => writeFileSync('out/debug/stopped.xml', tree)).catch(() => {});
} finally {
  await stopRecording().catch(() => {});
  result.finishedAt = new Date().toISOString();
  save();
  for (const child of children) child.kill('SIGTERM');
}
await sleep(1500);
process.exit(failed || !existsSync('out/ham.mp4') ? 1 : 0);
