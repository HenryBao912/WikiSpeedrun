#!/usr/bin/env node
// Foreign client errors — run: node scripts/testForeignErrors.js
// No network: server.js runs in this process and https.request (the Discord
// ping) is stubbed. ~3s.
//
// A script the browser injects (Google Translate in Chrome on iOS) reports its
// frames under our page's URL. They point outside the HTML we serve: logged as
// client_error_foreign, no ping.
//
// --server <path/to/server.js> runs against another copy (next to index.html).

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { EventEmitter } = require('events');

const argi = process.argv.indexOf('--server');
const serverPath = path.resolve(argi >= 0 ? process.argv[argi + 1] : path.join(__dirname, '..', 'server.js'));
let port; // picked by the system, so tests can run side by side
process.exitCode = 1; // until the summary: ending early must not look like a pass
const say = (...a) => process.stdout.write(a.join(' ') + '\n');

process.env.DISCORD_WEBHOOK_URL = 'https://discord.invalid/hook';
for (const k of ['DATABASE_URL', 'GA_MEASUREMENT_ID', 'GA_API_SECRET', 'RAILWAY_ENVIRONMENT']) delete process.env[k];
let pings = 0;
https.request = function () {
  pings++;
  const req = new EventEmitter();
  req.setTimeout = req.write = req.end = req.destroy = () => {};
  return req;
};
const logs = [];
console.log = (line) => { try { logs.push(JSON.parse(line)); } catch (_) {} };
console.error = () => {};

const tmp = path.join(path.dirname(serverPath), `_testForeignErrors_patched_${process.pid}.cjs`);
fs.writeFileSync(tmp, fs.readFileSync(serverPath, 'utf8').replace(/^module\.exports = \{/m, 'module.exports = {\n  server,')
  // More pings than this test sends, so "no ping" is never the flood cap.
  .replace('const _webhook = { tokens: 12, last: 0, MAX: 12,', 'const _webhook = { tokens: 100, last: 0, MAX: 100,'));
let s;
try { s = require(tmp); } finally { fs.unlinkSync(tmp); }

let pass = 0, fail = 0;
const ok = (label, cond) => { say((cond ? '  ✅ ' : '  ❌ ') + label); cond ? pass++ : fail++; };

const request = (p, headers = {}) => new Promise(resolve => http.get({ host: '127.0.0.1', port, path: p, headers, agent: false }, res => {
  let body = ''; res.setEncoding('utf8'); res.on('data', d => body += d); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
}));
const get = async p => (await request(p)).body;
let build; // the id the served page sends with its reports
let n = 0;
// Returns [logged event, pinged?]. A fresh message each time, past the ping cooldown.
async function report(stack, extra = {}) {
  const message = `Maximum call stack size exceeded. #${++n}`;
  const at = logs.length, before = pings;
  await new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port, path: '/clientlog', method: 'POST', agent: false }, res => { res.resume(); res.on('end', resolve); });
    req.end(JSON.stringify({ message, stack, kind: 'client_error', url: '/r/0194E', build, ...extra }));
  });
  const log = logs.slice(at).find(l => l.message === message);
  return [log?.event, pings > before, log];
}

const OURS = 'https://wikispeedrun.io';
// The stack iPhone Chrome sent.
const TRANSLATE = ['@:199:68', '@:196:249', '@:199:39', '@:206:51', 'Ck@:236:377', 'Ak@:236:70', 'Ck@:236:403', 'Ak@:236:70']
  .map(f => f.replace('@:', `@${OURS}/r/0194E:`)).join('\n');

(async () => {
  await new Promise((resolve, reject) => {
    s.server.once('error', reject);
    s.server.listen(0, '127.0.0.1', () => { port = s.server.address().port; resolve(); });
  });
  const html = await get('/');
  const lines = html.split(/\r\n|\r|\n/);
  build = /BUILD = '([0-9a-f]{8})'/.exec(html)?.[1];
  // Positions that really exist in the page: inside lines of its main script.
  const inside = lines.map((l, i) => [l.length, i + 1]).filter(([len, i]) => i > 1000 && len > 40).slice(0, 4).map(([len, i]) => `${i}:${len - 5}`);
  const outside = [`1:400`, `${lines.length + 10}:1`, `${lines.length + 20}:5`, `2:900`];
  const safari = (where, route = '/') => where.map((p, i) => `f${i}@${OURS}${route}:${p}`).join('\n');
  const chrome = (where, route = '/') => ['RangeError: x', ...where.map((p, i) => i ? `    at f${i} (${OURS}${route}:${p})` : `    at ${OURS}${route}:${p}`)].join('\n');
  const foreign = r => r[0] === 'client_error_foreign' && !r[1];
  const ours = r => r[0] === 'client_error' && r[1];

  say('── Foreign ──');
  const t = await report(TRANSLATE);
  ok(`the Translate stack: ${t[0]}, ${t[1] ? 'pinged' : 'no ping'}`, foreign(t));
  ok('with the same fields', t[2]?.stack === TRANSLATE && t[2]?.path === '/r/0194E' && t[2]?.kind === 'client_error' && 'ua' in t[2]);
  ok('Chrome format', foreign(await report(chrome(outside))));
  ok('on a mode page', foreign(await report(safari(outside, '/wiki-race'))));
  ok('with the last frame cut off', foreign(await report(safari(outside) + `\nf@${OURS}/:2`)));
  ok('an unhandled rejection too', foreign(await report(TRANSLATE, { kind: 'client_unhandledrejection' })));

  say('── Ours, or can\'t tell ──');
  ok('frames inside the page', ours(await report(safari(inside))));
  ok('Chrome format, inside', ours(await report(chrome(inside, '/r/0194e'))));
  ok('half outside is not more than half', ours(await report(safari([...inside.slice(0, 2), ...outside.slice(0, 2)]))));
  ok('no stack', ours(await report(null)));
  ok('frames of /purify.min.js don\'t count', ours(await report(safari(['1:9000', '2:12000'], '/purify.min.js'))));
  ok('another site\'s frames don\'t count', ours(await report('f@https://example.com/:900:900\ng@https://example.com/:901:901')));
  ok('a cut column in a full-length stack is not counted', ours(await report(safari(inside.slice(0, 1)) + '\n' + 'x'.repeat(1000) + '\n' + safari(outside.slice(0, 1)))));

  say('── Only the current build is judged by position ──');
  const raw = fs.readFileSync(path.join(path.dirname(serverPath), 'index.html'), 'utf8');
  const hash = require('crypto').createHash('sha1').update(raw).digest('hex').slice(0, 8);
  ok(`the page carries the hash of index.html (${build})`, build === hash && !html.includes('__BUILD_ID__'));
  ok('line numbers are unchanged', lines.length === raw.split(/\r\n|\r|\n/).length);
  // A real frame of an older page: no build in the report.
  const older = `navigateTo@${OURS}/:${lines.length + 100}:7`;
  ok('no build (an older tab): ours, with a ping', ours(await report(older, { build: undefined })));
  ok('another build: ours, with a ping', ours(await report(TRANSLATE, { build: '0'.repeat(8) })));
  const junk = await report(TRANSLATE, { build: { x: 'y'.repeat(100) } });
  ok('a junk build field is dropped', ours(junk) && junk[2]?.build === null);
  const page = await request('/', { 'Accept-Encoding': 'br' });
  const etag = page.headers.etag;
  const sha = require('crypto').createHash('sha1').update(html).digest('hex').slice(0, 16);
  ok('the ETag is that of the served page', etag === `"${sha}"`);
  ok('and still revalidates to 304', (await request('/', { 'If-None-Match': etag })).status === 304);

  say(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { say('❌ crashed:', e.stack || e); process.exit(2); });
