// Shared by testDailyDeadline.js and testRaces.js (not a test itself): loads
// server.js in this process, with https.get answering for Wikipedia (any
// request can be held) and a stub `pg` that records the writes, and drives it
// the way a browser does.

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const Module = require('module');
const { EventEmitter } = require('events');

// Fails unless a test reaches its summary: a server that can't start would
// otherwise let the process run out of work and exit 0.
process.exitCode = 1;
let port; // picked by the system, so tests can run side by side
const CHECK_WAIT_MS = 1500; // stands in for the 60 s cap, where a test asks
const say = (...a) => process.stdout.write(a.join(' ') + '\n');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const argi = process.argv.indexOf('--server');
const serverPath = path.resolve(argi >= 0 ? process.argv[argi + 1] : path.join(__dirname, '..', 'server.js'));

// Tests start many games a minute. testMarathonStock.js tests the limit.
process.env.WIKI_LIMIT_PER_MIN ||= '100000';
process.env.DATABASE_URL = 'postgres://localhost/stub';
for (const k of ['DISCORD_WEBHOOK_URL', 'GA_MEASUREMENT_ID', 'GA_API_SECRET', 'RAILWAY_ENVIRONMENT']) delete process.env[k];
const writes = [];
const realLoad = Module._load;
Module._load = function (request) {
  if (request !== 'pg') return realLoad.apply(this, arguments);
  return { Pool: class { on() {} async end() {} async query(sql, params) { if (/insert into daily_results/.test(sql)) writes.push(params); return { rows: [] }; } } };
};
const logs = [];
console.log = (line) => { try { logs.push(JSON.parse(line)); } catch (_) {} };
console.error = () => {};

// ── Fake Wikipedia ──
const links = new Map();     // title -> outgoing links
const more = new Map();      // title -> links on a second page; null: that page fails
const redirects = new Map(); // title -> target
let hold = () => false;      // (params) => true: don't answer until release()
let held = [];
let refuse = () => false;    // (params) => true: answer 429
const refuseIf = f => { refuse = f; };
const requests = [];         // every request: { p, t }
const holdIf = f => { hold = f; };
const spaced = t => String(t || '').replace(/_/g, ' ');
function respond(p) {
  const title = spaced(p.titles || p.bltitle);
  if (p.list === 'backlinks') return { query: { backlinks: Array.from({ length: 20 }, (_, i) => ({ ns: 0, title: `${title} back ${i}` })) } };
  const page = (t, extra) => ({ query: { pages: { 1: { ns: 0, title: t, ...extra } } } });
  if (p.prop === 'links') {
    let l = links.get(spaced(redirects.get(title) || title)) || ['Filler'];
    if (more.has(title) && !p.pltitles) {
      if (!p.plcontinue) return { continue: { plcontinue: '2' }, ...page(title, { links: l.map(t => ({ ns: 0, title: t })) }) };
      l = more.get(title);
      if (!l) return { error: { code: 'badvalue', info: 'stub' } };
    }
    if (p.pltitles) l = l.filter(x => x.toLowerCase() === spaced(p.pltitles).toLowerCase());
    return page(redirects.get(title) || title, { links: l.map(t => ({ ns: 0, title: t })) });
  }
  if (p.prop === 'redirects') {
    // As the real API: the destination's aliases include its redirects.
    const from = [...redirects].filter(([, to]) => spaced(to) === title).map(([t]) => ({ ns: 0, title: t }));
    return page(title, from.length ? { redirects: from } : {});
  }
  return page(redirects.get(title) || title, {});
}
https.get = function (url, opts, cb) {
  const u = new URL(String(url));
  const p = Object.fromEntries(u.searchParams);
  const req = new EventEmitter();
  let dead = false, timer;
  requests.push({ p, t: Date.now() });
  req.setTimeout = (ms, fn) => { timer = setTimeout(fn, ms); timer.unref(); return req; };
  req.destroy = (err) => { if (!dead) { dead = true; clearTimeout(timer); setImmediate(() => { if (err) req.emit('error', err); req.emit('close'); }); } return req; };
  const answer = () => {
    if (dead) return;
    dead = true; clearTimeout(timer);
    const res = new EventEmitter();
    const no = refuse(p);
    Object.assign(res, { statusCode: no ? 429 : 200, headers: no ? { 'retry-after': '1' } : {}, complete: true });
    cb(res);
    res.emit('data', JSON.stringify(respond(p)));
    res.emit('end');
    req.emit('close');
  };
  if (hold(p)) held.push({ p, answer }); else setTimeout(answer, 10);
  return req;
};

const GRACE_MS = 300; // stands in for the 30 s disconnect grace
const internals = ['server', 'cacheKey', 'cacheSet', 'isLegalMove', 'rememberWikiTitle', 'linkCache', 'backlinkCache', 'redirectCache', 'aliasCache', 'dailyLeaderboards',
  // A test can ask for more, and for smaller constants ([from, to] pairs).
  ...(global.WIKI_KIT?.internals || [])];
let src = fs.readFileSync(serverPath, 'utf8').replace(/^module\.exports = \{/m, 'module.exports = {\n  setCheckWait: typeof DAILY_CHECK_WAIT_MS === \'undefined\' ? undefined : v => { DAILY_CHECK_WAIT_MS = v; },\n' +
  internals.map(n => `  ${n}: typeof ${n} === 'undefined' ? undefined : ${n},`).join('\n'))
  .replace('const DAILY_CHECK_WAIT_MS =', 'let DAILY_CHECK_WAIT_MS =')
  .replace('const DISCONNECT_GRACE_MS = 30_000;', `const DISCONNECT_GRACE_MS = ${GRACE_MS};`);
for (const [from, to] of global.WIKI_KIT?.replace || []) {
  if (!src.includes(from)) say(`  (not in this server: ${from})`);
  src = src.replace(from, to);
}
const tmp = path.join(path.dirname(serverPath), `_wikiTestKit_patched_${process.pid}.cjs`);
fs.writeFileSync(tmp, src);
let s;
try { s = require(tmp); } finally { fs.unlinkSync(tmp); }

let pass = 0, fail = 0;
const ok = (label, cond) => { say((cond ? '  ✅ ' : '  ❌ ') + label); cond ? pass++ : fail++; };

// ── A browser ──
function connect(query = '') { // '?playerId=…&rt=…' to come back after a drop
  return new Promise((resolve, reject) => {
    const events = [];
    const req = http.get({ host: '127.0.0.1', port, path: '/events' + query, agent: false }, res => {
      let buf = '';
      res.on('data', d => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i).trim(); buf = buf.slice(i + 2);
          if (!block.startsWith('data: ')) continue;
          const msg = JSON.parse(block.slice(6));
          events.push(msg);
          if (msg.type === 'connected') resolve(c);
        }
      });
    });
    req.on('error', reject);
    const c = {
      events,
      // Resolves with { ok…, ms }. A reply later than `limit` is a failure.
      act(msg, limit = 7000) {
        const me = events.find(e => e.type === 'connected');
        const t0 = Date.now();
        return new Promise(done => {
          const r = http.request({ host: '127.0.0.1', port, path: '/action', method: 'POST', headers: { 'X-Player-Id': me.playerId, 'X-Csrf-Token': me.csrfToken } }, res => {
            let body = '';
            res.on('data', d => body += d);
            res.on('end', () => { clearTimeout(t); done({ ...JSON.parse(body), ms: Date.now() - t0 }); });
          });
          const t = setTimeout(() => { r.destroy(); done({ timedOut: true, ms: Date.now() - t0 }); }, limit);
          r.on('error', () => {});
          r.end(JSON.stringify(msg));
        });
      },
      async waitFor(type, ms = 5000) {
        for (const until = Date.now() + ms; Date.now() < until; await sleep(20)) {
          const e = events.find(x => x.type === type);
          if (e) return e;
        }
        return null;
      },
      close: () => req.destroy(),
    };
  });
}
const board = () => new Promise(resolve => http.get({ host: '127.0.0.1', port, path: '/daily/leaderboard', agent: false }, res => {
  let body = ''; res.on('data', d => body += d); res.on('end', () => resolve(JSON.parse(body).entries));
}));

const { destination, origin } = s.getDailyChallenge();
const ORIGIN = spaced(origin), GOAL = spaced(destination), ALIAS = `Old name of ${GOAL}`;
const id = n => `v2-${String(n).padStart(32, '0')}`;

async function release() {
  hold = () => false;
  held.splice(0).forEach(h => h.answer());
  await sleep(400);
}
// Answer only the held requests `which` picks; the rest stay held.
async function releaseOnly(which) {
  const before = hold;
  hold = p => !which(p) && before(p);
  const now = held.filter(h => which(h.p));
  held = held.filter(h => !which(h.p));
  now.forEach(h => h.answer());
  await sleep(400);
}
const start = () => new Promise((resolve, reject) => {
  s.server.once('error', reject);
  s.server.listen(0, '127.0.0.1', () => { port = s.server.address().port; resolve(); });
});
async function fresh() {
  await release();
  for (const c of [s.linkCache, s.backlinkCache, s.redirectCache, s.aliasCache, s.dailyLeaderboards]) c.clear();
  writes.length = 0; logs.length = 0;
}
async function startDaily(anonId) {
  const c = await connect();
  await c.act({ type: 'start_daily', name: 'First name', anonId });
  if (!await c.waitFor('game_start')) throw new Error('no game_start');
  await sleep(150); // let the background warm-up run
  return c;
}
const click = (c, article) => c.act({ type: 'navigate', article: article.replace(/ /g, '_') });
const linkHold = title => p => p.prop === 'links' && !p.pltitles && spaced(p.titles) === title;

const results = () => ({ pass, fail });
module.exports = {
  s, say, sleep, ok, results, start, fresh, release, releaseOnly, holdIf, refuseIf, requests, linkHold, connect, startDaily, click, board,
  links, more, redirects, writes, logs, spaced, id, ORIGIN, GOAL, ALIAS, CHECK_WAIT_MS, GRACE_MS,
};
