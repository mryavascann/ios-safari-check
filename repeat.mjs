/* Opens the page again and again with no internet, on new simulators, and times how long it takes to come. */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { PNG } from 'pngjs';

const { SITE_URL, DEVICE, IOS } = process.env;
const PHONE = `${SITE_URL}/recipient.html`;
const SAFARI = 'com.apple.mobilesafari';
const RUNTIME = `com.apple.CoreSimulator.SimRuntime.iOS-${IOS.replace('.', '-')}`;
mkdirSync('out', { recursive: true });
const simctl = (...args) => execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 });
const pf = (...args) => { try { execFileSync('sudo', ['pfctl', ...args], { stdio: 'ignore' }); } catch { /* checked by curl */ } };
const online = () => { try { execFileSync('curl', ['-s', '-m', '5', '-o', '/dev/null', PHONE]); return true; } catch { return false; } };
/* drop: a Wi-Fi with no internet behind it, nothing answers. return: refused at once, as with no network. */
function cut(kind) {
  writeFileSync('/tmp/cut.conf', kind === 'drop' ? 'set skip on lo0\nblock drop quick all\n' : 'set skip on lo0\nblock return quick all\n');
  pf('-f', '/tmp/cut.conf'); pf('-E'); pf('-F', 'states');
}
const restore = () => pf('-d');

/** The page is there when its yellow button is drawn. */
function drawn(udid, file) {
  simctl('io', udid, 'screenshot', file);
  const { width, height, data } = PNG.sync.read(readFileSync(file));
  let yellow = 0;
  let all = 0;
  for (let y = 0; y < height; y += 12) for (let x = 0; x < width; x += 12) {
    const at = (y * width + x) * 4;
    all += 1;
    if (data[at] > 215 && data[at + 1] > 150 && data[at + 1] < 205 && data[at + 2] < 110) yellow += 1;
  }
  return yellow / all > 0.04;
}
async function appears(udid, file, seconds, sampleAs) {
  const from = Date.now();
  let sampled = 0;
  while (Date.now() - from < seconds * 1000) {
    if (drawn(udid, file)) return Number(((Date.now() - from) / 1000).toFixed(1));
    /* Still blank: write down what Safari's page process is doing at this moment. */
    if (sampleAs && sampled < 3 && Date.now() - from > 5000 + sampled * 7000) {
      sampled += 1;
      try {
        const pid = execFileSync('pgrep', ['-n', '-f', 'WebKit.WebContent'], { encoding: 'utf8' }).trim();
        execFileSync('sudo', ['sample', pid, '2', '-mayDie', '-file', `out/${sampleAs}-${sampled}.sample.txt`], { stdio: 'ignore', timeout: 25000 });
      } catch (error) { console.log(`sample: ${String(error.message).slice(0, 120)}`); }
    }
    await sleep(300);
  }
  return null;
}
const rows = [];
spawn('bash', ['-c', 'while true; do sleep 330; sudo pfctl -d; done'], { detached: true, stdio: 'ignore' }).unref();
for (const [round, wait] of [[1, 15], [2, 15]]) {
  const udid = simctl('create', `again-${round}`, DEVICE, RUNTIME).trim();
  try {
    simctl('boot', udid);
    simctl('bootstatus', udid, '-b');
    for (let attempt = 1; ; attempt += 1) { try { simctl('openurl', udid, PHONE); break; } catch (error) { if (attempt === 4) throw error; await sleep(8000); } }
    const first = await appears(udid, `out/${round}-first.png`, 200);
    if (first === null) { rows.push({ round, wait, first }); console.log(`round ${round}: the first visit never came`); continue; }
    await sleep(wait * 1000);
    for (const [turn, kind] of [[1, 'online'], [2, 'drop'], [3, 'online'], [4, 'return'], [5, 'drop'], [6, 'online']]) {
      if (kind === 'online') restore(); else cut(kind);
      const off = !online();
      simctl('terminate', udid, SAFARI);
      await sleep(1500);
      simctl('openurl', udid, PHONE);
      const file = `out/${round}-${turn}-${kind}.png`;
      const seconds = await appears(udid, file, 60, `${round}-${turn}-${kind}`);
      const load = execFileSync('sysctl', ['-n', 'vm.loadavg'], { encoding: 'utf8' }).trim();
      const row = { round, wait, turn, kind, off, seconds, load };
      if (seconds === null) {
        const log = simctl('spawn', udid, 'log', 'show', '--last', '1m', '--info', '--debug', '--style', 'compact', '--predicate', 'subsystem == "com.apple.WebKit" AND (category CONTAINS "ServiceWorker" OR category == "Network" OR category == "Loading" OR category == "ProcessSuspension")');
        writeFileSync(`out/${round}-${turn}.log`, log);
        /* Does the same page come once the network is back, without opening it again? */
        restore();
        row.afterNetwork = await appears(udid, `out/${round}-${turn}-after.png`, 40);
      }
      rows.push(row);
      console.log(JSON.stringify(row));
    }
  } catch (error) { console.log(`round ${round}: ${String(error.message).slice(0, 300)}`); }
  finally {
    restore();
    try { simctl('shutdown', udid); simctl('delete', udid); } catch { /* already gone */ }
    writeFileSync('out/again.json', JSON.stringify({ device: DEVICE, ios: IOS, rows }, null, 2));
    await sleep(3000);
  }
}
process.exit(0);
