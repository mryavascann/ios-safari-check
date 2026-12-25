/* Opens the home page and the app in Safari on the Mac and compares the drawn size of the pictures with their frames. */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

const { SITE_URL } = process.env;
mkdirSync('out', { recursive: true });
let session = '';
const send = (method, path, body) => new Promise((resolve, reject) => {
  const data = body === undefined ? undefined : JSON.stringify(body);
  const request = http.request({ host: '127.0.0.1', port: 4444, method, path, headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {} }, (response) => {
    let text = '';
    response.on('data', (chunk) => { text += chunk; });
    response.on('end', () => { const value = text ? JSON.parse(text).value : null; response.statusCode >= 400 ? reject(new Error(String(value?.message ?? text).slice(0, 300))) : resolve(value); });
  });
  request.on('error', reject);
  if (data) request.write(data);
  request.end();
});
const wd = (method, path, body) => send(method, `/session/${session}${path}`, body);
const run = (script, ...args) => wd('POST', '/execute/sync', { script, args });
const driver = spawn('safaridriver', ['-p', '4444'], { stdio: 'inherit' });
const rows = [];
try {
  await sleep(2500);
  session = (await send('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'safari' } } })).sessionId;
  console.log(await run('return navigator.userAgent'));
  console.log('tan(atan2(100px, 200px)) should be 0.5:', await run(`const n = document.createElement('div'); n.style.transform = 'scale(tan(atan2(100px, 200px)))'; document.body.append(n); const t = getComputedStyle(n).transform; n.remove(); return t;`));
  for (const [width, height] of [[1440, 900], [1024, 768], [820, 1100]]) {
    await wd('POST', '/window/rect', { width, height });
    await wd('POST', '/url', { url: `${SITE_URL}/` });
    await sleep(4000);
    const tall = await run('return document.documentElement.scrollHeight');
    const view = await run('return innerHeight');
    for (let index = 0; index * view < tall && index < 8; index += 1) {
      await run('scrollTo(0, arguments[0])', index * view);
      await sleep(1800);
      const row = await run(`return { width: innerWidth, wide: document.documentElement.scrollWidth - innerWidth, step: document.querySelector('.stage')?.dataset.step,
        pictures: [...document.querySelectorAll('.desk')].map((desk) => { const b = desk.getBoundingClientRect(), f = desk.parentElement.getBoundingClientRect();
          return { transform: getComputedStyle(desk).transform, drawn: [b.width, b.height].map(Math.round), frame: [f.width, f.height].map(Math.round) }; }) };`);
      rows.push(row); console.log(JSON.stringify(row));
      writeFileSync(`out/mac-${width}-${index + 1}.png`, Buffer.from(await wd('GET', '/screenshot'), 'base64'));
    }
  }
} catch (error) { console.log(`stopped: ${error.message}`); process.exitCode = 1; }
finally { writeFileSync('out/mac.json', JSON.stringify(rows, null, 2)); if (session) await send('DELETE', `/session/${session}`).catch(() => {}); driver.kill(); }
