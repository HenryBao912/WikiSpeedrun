#!/usr/bin/env node
// Client-address and limit tests — run: node scripts/testLimits.js
// No network: server.js runs in this process on a local port, with a stub `pg`
// that only records queries. ~5s.
//
//   1. The client address comes from X-Real-IP (public addresses only), never
//      from X-Forwarded-For or the socket. An address we can't know is null, not a proxy's.
//   2. Per-IP limits count IPv6 by /64.
//   3. Global caps on /clientlog and /pageview, spent only by requests that
//      would be recorded. Unknown addresses skip the per-IP limits. /perf's
//      own per-IP and global limits hold.
//   4. Per-IP cap on SSE sessions: classrooms fit, session 201 is refused,
//      reconnects pass, places come back after the disconnect grace.
//
// --server <path/to/server.js> runs against another copy (it must sit next to
// index.html), e.g. the code from before this change.

const fs = require('fs');
const path = require('path');
const http = require('http');
const Module = require('module');

const argi = process.argv.indexOf('--server');
const serverPath = path.resolve(argi >= 0 ? process.argv[argi + 1] : path.join(__dirname, '..', 'server.js'));
let port; // picked by the system, so tests can run side by side
const GRACE_MS = 700; // stands in for the 30 s disconnect grace
process.exitCode = 1; // until the summary: ending early must not look like a pass
const say = (...a) => process.stdout.write(a.join(' ') + '\n');
const sleep = ms => new Promise(r => setTimeout(r, ms));

process.env.DATABASE_URL = 'postgres://localhost/stub';
process.env.RAILWAY_ENVIRONMENT = 'test';
for (const k of ['DISCORD_WEBHOOK_URL', 'GA_MEASUREMENT_ID', 'GA_API_SECRET', 'MAX_SSE_PER_IP']) delete process.env[k];

const queries = [];
const realLoad = Module._load;
Module._load = function (request) {
  if (request !== 'pg') return realLoad.apply(this, arguments);
  return { Pool: class { on() {} async query(sql, params) { queries.push({ sql, params }); return { rows: [] }; } async end() {} } };
};
const logs = [];
console.log = (line) => { try { logs.push(JSON.parse(line)); } catch (_) {} };
console.error = () => {};

const internals = ['server', 'players', 'clientIpFromReq', 'ipLimitKey', 'pageviewGlobal', 'clientLogGlobal'];
const src = fs.readFileSync(serverPath, 'utf8')
  .replace('const DISCONNECT_GRACE_MS = 30_000;', `const DISCONNECT_GRACE_MS = ${GRACE_MS};`)
  .replace(/^module\.exports = \{/m, 'module.exports = {\n' +
    internals.map(n => `  ${n}: typeof ${n} === 'undefined' ? undefined : ${n},`).join('\n'));
const tmp = path.join(path.dirname(serverPath), `_testLimits_patched_${process.pid}.cjs`);
fs.writeFileSync(tmp, src);
let s;
try { s = require(tmp); } finally { fs.unlinkSync(tmp); }

let pass = 0, fail = 0;
const ok = (label, cond) => { say((cond ? '  ✅ ' : '  ❌ ') + label); cond ? pass++ : fail++; };

const fakeReq = (headers, remoteAddress = '100.64.0.5') => ({ headers, socket: { remoteAddress } });
const ipOf = (real, remote) => s.clientIpFromReq(fakeReq(real === undefined ? {} : { 'x-real-ip': real }, remote));

function post(pathname, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'POST', headers: { 'User-Agent': 'test-browser', ...headers } },
      res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(body);
  });
}
const report = (headers) => post('/clientlog', JSON.stringify({ message: 'boom', kind: 'client_error' }), headers);
const view = (headers) => post('/pageview', JSON.stringify({ vid: 'visitor-1234567', page: '/' }), headers);
const pageRows = () => queries.filter(q => q.params && q.params[2] === 'page_view').length;

const open = [];
// Opens /events; resolves with the status and, for a 200, the 'connected' data.
function sse(headers = {}, query = '') {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/events' + query, headers, agent: false }, res => {
      if (res.statusCode !== 200) { res.resume(); return resolve({ status: res.statusCode, retry: res.headers['retry-after'] }); }
      let buf = '';
      res.on('data', d => {
        buf += d;
        const m = /data: (\{.*"connected".*\})\n/.exec(buf);
        if (m) { buf = ''; resolve({ status: 200, ...JSON.parse(m[1]), req }); }
      });
    });
    req.on('error', reject);
    open.push(req);
  });
}
const many = async (n, fn) => { const out = []; for (let i = 0; i < n; i += 50) out.push(...await Promise.all(Array.from({ length: Math.min(50, n - i) }, (_, k) => fn(i + k)))); return out; };
const passed = list => list.filter(x => x.status === 200).length;

(async () => {
  await new Promise((resolve, reject) => {
    s.server.once('error', reject);
    s.server.listen(0, '127.0.0.1', () => { port = s.server.address().port; resolve(); });
  });

  say('── 1. Client address ──');
  ok('X-Real-IP is used', ipOf('203.0.113.7') === '203.0.113.7');
  ok('X-Forwarded-For is ignored', s.clientIpFromReq(fakeReq({ 'x-forwarded-for': '198.51.100.9', 'x-real-ip': '203.0.113.7' })) === '203.0.113.7'
    && s.clientIpFromReq(fakeReq({ 'x-forwarded-for': '198.51.100.9' })) === null);
  ok('::ffff: form is unwrapped (dotted and hex)', ipOf('::ffff:203.0.113.7') === '203.0.113.7' && ipOf('::ffff:cb00:7107') === '203.0.113.7');
  const notPublic = ['10.1.2.3', '127.0.0.1', '169.254.1.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '100.64.0.1', '100.127.255.255',
    '0.0.0.0', '224.0.0.1', '::1', '::', 'fe80::1', 'fe80::1%eth0', 'fd12:3456::1', 'fc00::1', '::ffff:10.0.0.1', '::ffff:192.168.0.1'];
  const leaked = notPublic.filter(a => ipOf(a, a) !== null);
  ok(`private, loopback, link-local, CGNAT and ULA are unknown (${leaked.join(' ') || 'all null'})`, leaked.length === 0);
  ok('neighbours of those ranges are public', ['172.32.0.1', '172.15.0.1', '100.128.0.1', '100.63.0.1', '2001:4860::1'].every(a => ipOf(a) === a));
  ok('junk, lists and over-long values are not used', ['abc', '1.2.3.4, 5.6.7.8', '999.1.1.1', '2'.repeat(5000)].every(a => ipOf(a) === null));
  // A public peer can be a proxy that many players share.
  ok('the socket address is never used', ipOf(undefined, '203.0.113.9') === null && ipOf('nonsense', '::ffff:203.0.113.9') === null);
  ok(`client_ip_unknown is logged once (${logs.filter(l => l.event === 'client_ip_unknown').length})`, logs.filter(l => l.event === 'client_ip_unknown').length === 1);

  say('── 2. IPv6 counts by /64 ──');
  const key = a => s.ipLimitKey?.(fakeReq({ 'x-real-ip': a }));
  ok(`one /64, any spelling, one key (${key('2001:db8:1:2::1')})`, !!key('2001:db8:1:2::1') &&
    new Set(['2001:db8:1:2::1', '2001:0DB8:0001:0002:ffff:ffff:ffff:ffff', '2001:db8:1:2:3:4:5:6'].map(key)).size === 1);
  ok('another /64 is another key', key('2001:db8:1:3::1') !== key('2001:db8:1:2::1'));
  ok('"::" inside the first four groups is expanded', key('2001:db8::5:6:7:8') === key('2001:db8:0:0:1:2:3:4') && key('2001::1') === key('2001:0:0:0:ffff::'));
  ok('IPv4 is its own key', key('203.0.113.7') === '203.0.113.7');

  say('── 3. Global caps and unknown addresses ──');
  const BOT = { 'User-Agent': 'Googlebot' };
  for (let i = 0; i < 40; i++) {
    await post('/clientlog', 'not json');
    await post('/clientlog', JSON.stringify({ message: 'Script error.' }));
    await post('/pageview', 'not json');
    await post('/pageview', '{}');
    await view(BOT);
  }
  const reports = [];
  for (let i = 0; i < 40; i++) reports.push(await report());
  const logged = reports.filter(c => c === 204).length;
  ok(`/clientlog: junk and noise spend nothing, 30 reports pass, then 429 (${logged} passed)`, logged >= 30 && logged <= 33 && reports.at(-1) === 429);
  const before = pageRows();
  const views = [];
  for (let i = 0; i < 360; i++) views.push(await view());
  const rows = pageRows() - before;
  ok(`/pageview: junk and bots spend nothing, ~300 views recorded (${rows})`, rows >= 300 && rows <= 320);
  ok('/pageview over the cap still answers 204', views.every(c => c === 204));
  for (const cap of [s.pageviewGlobal, s.clientLogGlobal]) if (cap) cap.since = 0; // the drop window has passed
  await view(); await report();
  ok('drops are counted and logged', logs.some(l => l.event === 'page_view_dropped' && l.global_limited >= 40)
    && logs.some(l => l.event === 'client_error_dropped' && l.global_limited >= 7));
  const reset = () => { for (const cap of [s.pageviewGlobal, s.clientLogGlobal]) if (cap) cap.tokens = cap.max; };

  reset();
  const ip = { 'X-Real-IP': '203.0.113.20' };
  const limited = [];
  for (let i = 0; i < 14; i++) limited.push(await report({ ...ip, 'X-Forwarded-For': `198.51.100.${i}` }));
  ok(`per-IP /clientlog limit holds whatever X-Forwarded-For says (${limited.filter(c => c === 204).length} of 14)`, limited.filter(c => c === 204).length === 10);
  const v6 = [];
  for (let i = 0; i < 14; i++) v6.push(await report({ 'X-Real-IP': `2001:db8:9:9::${i + 1}` }));
  ok(`addresses of one /64 share it (${v6.filter(c => c === 204).length} of 14)`, v6.filter(c => c === 204).length === 10);

  // /perf has its own buckets on the same code.
  const perf = async (n, headers) => {
    const at = logs.filter(l => l.event === 'article_load').length;
    for (let i = 0; i < n; i++) await post('/perf', JSON.stringify({ ok: true, total_ms: 5 }), headers);
    return logs.filter(l => l.event === 'article_load').length - at;
  };
  const one = await perf(50, { 'X-Real-IP': '203.0.113.30' });
  ok(`/perf per address: 40 of 50 logged (${one})`, one >= 40 && one <= 41);
  const all = await perf(100);
  ok(`/perf global: 120 in all (${one + all})`, one + all >= 120 && one + all <= 123);

  say('── 4. SSE sessions per address ──');
  const school = { 'X-Real-IP': '203.0.113.50' };
  const room = await many(30, () => sse(school));
  ok(`30 players from one address pass (${passed(room)})`, passed(room) === 30);
  const rest = await many(170, () => sse(school));
  ok(`200 sessions from one address pass (${passed(room) + passed(rest)})`, passed(room) + passed(rest) === 200);
  const over = await sse(school);
  ok(`session 201 is refused: ${over.status}, Retry-After ${over.retry}`, over.status === 503 && over.retry === '10');
  const spoof = await sse({ ...school, 'X-Forwarded-For': '198.51.100.1' });
  ok('X-Forwarded-For does not get round it', spoof.status === 503);
  ok('sse_ip_capped is logged once, without the address', logs.filter(l => l.event === 'sse_ip_capped').length === 1
    && !JSON.stringify(logs.filter(l => l.event === 'sse_ip_capped')).includes('203.0.113.50'));
  const other = await sse({ 'X-Real-IP': '203.0.113.51' });
  ok('another address still gets in', other.status === 200);
  const me = room[0];
  const again = await sse(school, `?playerId=${me.playerId}&rt=${me.reconnectToken}`);
  ok('a genuine reconnect passes at the cap', again.status === 200 && again.playerId === me.playerId);
  const stolen = await sse(school, `?playerId=${room[1].playerId}&rt=wrong`);
  ok('a known id without its token does not', stolen.status === 503);
  // A reconnect from a new network stays charged to the first address, or
  // moving sessions across would free places for ever.
  const moved = await sse({ 'X-Real-IP': '203.0.113.52' }, `?playerId=${room[2].playerId}&rt=${room[2].reconnectToken}`);
  ok('a session that changed network still holds its first place', moved.status === 200 && (await sse(school)).status === 503);
  for (const x of rest.slice(0, 5)) x.req?.destroy();
  await sleep(100);
  ok('places are held during the disconnect grace', (await sse(school)).status === 503);
  await sleep(GRACE_MS + 300);
  const back = [];
  for (let i = 0; i < 6; i++) back.push((await sse(school)).status);
  ok(`5 places come back after the grace (${back.join(',')})`, back.join() === '200,200,200,200,200,503');
  const unknown = await many(205, () => sse());
  ok(`an unknown address has no per-IP cap (${passed(unknown)} of 205)`, passed(unknown) === 205);

  say(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { say('❌ crashed:', e.stack || e); process.exit(2); });
