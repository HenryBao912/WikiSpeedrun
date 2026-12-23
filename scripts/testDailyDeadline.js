#!/usr/bin/env node
// Daily clicks under a slow Wikipedia — run: node scripts/testDailyDeadline.js
// No network: server.js runs in this process, https.get answers for Wikipedia
// and can hold any request, and a stub `pg` records the writes. ~35s.
//
//   1. With a Wikipedia that never answers, a daily click still gets its reply
//      in about 3.5 s, winning or not.
//   2. A win that needs the redirect lookup is recognised when the answer
//      comes, timed at the click's arrival.
//   3. A check that outlives the reply holds the leaderboard row back. Illegal:
//      the row never appears. Legal: it does, with the name sent meanwhile.
//   4. Still first attempt only, and a row is not held for ever.
//
// --server <path/to/server.js> runs against another copy (next to index.html).

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const Module = require('module');
const { EventEmitter } = require('events');

const argi = process.argv.indexOf('--server');
const serverPath = path.resolve(argi >= 0 ? process.argv[argi + 1] : path.join(__dirname, '..', 'server.js'));
const PORT = 3122;
const CHECK_WAIT_MS = 1500; // stands in for the 60 s cap, in part 4 only
const say = (...a) => process.stdout.write(a.join(' ') + '\n');
const sleep = ms => new Promise(r => setTimeout(r, ms));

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
const redirects = new Map(); // title -> target
let hold = () => false;      // (params) => true: don't answer until release()
let held = [];
const spaced = t => String(t || '').replace(/_/g, ' ');
function respond(p) {
  const title = spaced(p.titles || p.bltitle);
  if (p.list === 'backlinks') return { query: { backlinks: Array.from({ length: 20 }, (_, i) => ({ ns: 0, title: `${title} back ${i}` })) } };
  const page = (t, extra) => ({ query: { pages: { 1: { ns: 0, title: t, ...extra } } } });
  if (p.prop === 'links') {
    let l = links.get(spaced(redirects.get(title) || title)) || ['Filler'];
    if (p.pltitles) l = l.filter(x => x.toLowerCase() === spaced(p.pltitles).toLowerCase());
    return page(title, { links: l.map(t => ({ ns: 0, title: t })) });
  }
  return page(redirects.get(title) || title, {});
}
https.get = function (url, opts, cb) {
  const u = new URL(String(url));
  const p = Object.fromEntries(u.searchParams);
  const req = new EventEmitter();
  let dead = false, timer;
  req.setTimeout = (ms, fn) => { timer = setTimeout(fn, ms); timer.unref(); return req; };
  req.destroy = (err) => { if (!dead) { dead = true; clearTimeout(timer); setImmediate(() => { if (err) req.emit('error', err); req.emit('close'); }); } return req; };
  const answer = () => {
    if (dead) return;
    dead = true; clearTimeout(timer);
    const res = new EventEmitter();
    Object.assign(res, { statusCode: 200, headers: {}, complete: true });
    cb(res);
    res.emit('data', JSON.stringify(respond(p)));
    res.emit('end');
    req.emit('close');
  };
  if (hold(p)) held.push(answer); else setTimeout(answer, 10);
  return req;
};

const internals = ['server', 'linkCache', 'backlinkCache', 'redirectCache', 'aliasCache', 'dailyLeaderboards'];
let src = fs.readFileSync(serverPath, 'utf8').replace(/^module\.exports = \{/m, 'module.exports = {\n  setCheckWait: typeof DAILY_CHECK_WAIT_MS === \'undefined\' ? undefined : v => { DAILY_CHECK_WAIT_MS = v; },\n' +
  internals.map(n => `  ${n}: typeof ${n} === 'undefined' ? undefined : ${n},`).join('\n'))
  .replace('const DAILY_CHECK_WAIT_MS =', 'let DAILY_CHECK_WAIT_MS =');
const tmp = path.join(path.dirname(serverPath), '_testDailyDeadline_patched.cjs');
fs.writeFileSync(tmp, src);
let s;
try { s = require(tmp); } finally { fs.unlinkSync(tmp); }

let pass = 0, fail = 0;
const ok = (label, cond) => { say((cond ? '  ✅ ' : '  ❌ ') + label); cond ? pass++ : fail++; };

// ── A browser ──
function connect() {
  return new Promise((resolve, reject) => {
    const events = [];
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/events', agent: false }, res => {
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
          const r = http.request({ host: '127.0.0.1', port: PORT, path: '/action', method: 'POST', headers: { 'X-Player-Id': me.playerId, 'X-Csrf-Token': me.csrfToken } }, res => {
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
const board = () => new Promise(resolve => http.get({ host: '127.0.0.1', port: PORT, path: '/daily/leaderboard', agent: false }, res => {
  let body = ''; res.on('data', d => body += d); res.on('end', () => resolve(JSON.parse(body).entries));
}));

const { destination, origin } = s.getDailyChallenge();
const ORIGIN = spaced(origin), GOAL = spaced(destination), ALIAS = `Old name of ${GOAL}`;
const id = n => `v2-${String(n).padStart(32, '0')}`;

async function release() {
  hold = () => false;
  held.splice(0).forEach(f => f());
  await sleep(400);
}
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

(async () => {
  await new Promise(r => s.server.listen(PORT, '127.0.0.1', r));
  links.set(ORIGIN, ['Middle', GOAL]);
  links.set('Middle', ['Far', ALIAS, GOAL]);
  links.set('Not linked', [GOAL]);
  redirects.set(ALIAS, GOAL);

  say('── 1. A Wikipedia that never answers ──');
  await fresh();
  // The destination's aliases never arrive, so a click can't skip its lookup.
  hold = p => p.prop === 'redirects';
  let c = await startDaily(id(1));
  // The round is on; from here nothing at all gets answered.
  for (const m of [s.linkCache, s.backlinkCache, s.redirectCache, s.aliasCache]) m.clear();
  hold = () => true;
  const a = await click(c, 'Middle');
  ok(`a click is answered: ${a.ms} ms`, a.ok === true && a.ms < 4200);
  const b = await click(c, ALIAS);
  ok(`the click that needs the redirect lookup too: ${b.ms} ms`, b.ok === true && b.ms < 4200);
  const w = await click(c, GOAL);
  ok(`and the winning click: ${w.ms} ms`, w.ok === true && w.ms < 4200 && !!await c.waitFor('game_over', 500));
  ok('the row waits while its checks run', (await board()).length === 0 && writes.length === 0);
  c.close();

  say('── 2. A win found after the reply ──');
  await fresh();
  hold = p => !p.list && !p.prop && spaced(p.titles) === ALIAS || p.prop === 'redirects';
  c = await startDaily(id(2));
  await click(c, 'Middle');
  const t0 = Date.now();
  const late = await click(c, ALIAS);
  ok(`the reply does not wait for the lookup (${late.ms} ms)`, late.ok === true && late.ms < 4200 && !c.events.some(e => e.type === 'game_over'));
  await click(c, 'Filler'); // a click on from the goal page
  await release();
  const over = await c.waitFor('game_over');
  ok('the win is recognised when the answer comes', !!over && over.results[0].finished === true);
  ok(`the path ends at the winning click (${over?.results[0].path.length} pages)`, over?.results[0].path.length === 3);
  const time = over?.results[0].time;
  ok(`timed at the click's arrival, not the answer (${time} ms)`, time > 0 && time < Date.now() - t0 - 3000);
  await sleep(300);
  let rows = await board();
  ok('the board has it: won, 2 steps', rows.length === 1 && rows[0].won && rows[0].steps === 2);
  c.close();

  say('── 3. A check that outlives the reply ──');
  await fresh();
  hold = linkHold(ORIGIN);
  c = await startDaily(id(3));
  const bad = await click(c, 'Not linked'); // not a link on the start page
  ok(`an unchecked move goes through after the deadline (${bad.ms} ms)`, bad.ok === true && bad.ms < 4200);
  await click(c, GOAL);
  ok('the player gets the result screen at once', !!await c.waitFor('game_over', 500));
  ok('the board does not have the row yet', (await board()).length === 0);
  await release();
  ok('illegal: not on the board and not in the database', (await board()).length === 0 && writes.length === 0);
  ok('and it is logged', logs.some(l => l.event === 'daily_result_voided' && l.article === 'Not_linked'));
  c.close();

  await fresh();
  hold = linkHold(ORIGIN);
  c = await startDaily(id(4));
  await click(c, GOAL);
  await c.act({ type: 'update_daily_name', name: 'Second name' });
  ok('legal: held until the check ends', (await board()).length === 0);
  await release();
  rows = await board();
  ok(`then on the board, with the name sent meanwhile (${rows[0]?.name})`, rows.length === 1 && rows[0].won && rows[0].name === 'Second name');
  ok('and written once', writes.length === 1 && writes[0][2] === 'Second name');
  c.close();

  await fresh();
  hold = p => !p.list && !p.prop && spaced(p.titles) === ALIAS || p.prop === 'redirects';
  c = await startDaily(id(5));
  await click(c, 'Middle');
  await click(c, ALIAS);
  await c.act({ type: 'give_up_vote' });
  ok('gave up while the lookup ran: row held', !!await c.waitFor('game_over', 500) && (await board()).length === 0);
  await release();
  rows = await board();
  ok('the win still counts on the board', rows.length === 1 && rows[0].won === true && rows[0].steps === 2);
  c.close();

  say('── 4. First attempt only, and not for ever ──');
  for (const [first, label] of [[GOAL, 'legal'], ['Not linked', 'illegal']]) {
    await fresh();
    hold = linkHold(ORIGIN);
    c = await startDaily(id(6));
    await click(c, first);
    if (first !== GOAL) await click(c, GOAL);
    const d = await startDaily(id(6));
    await d.act({ type: 'give_up_vote' });
    ok(`a replay does not overtake a waiting ${label} first attempt`, (await board()).length === 0);
    await release();
    rows = await board();
    ok(`first attempt ${label}: the board has ${label === 'legal' ? 'the first' : 'the replay'}`,
      rows.length === 1 && rows[0].won === (label === 'legal'));
    c.close(); d.close();
  }
  await fresh();
  s.setCheckWait?.(CHECK_WAIT_MS);
  hold = linkHold(ORIGIN);
  c = await startDaily(id(7));
  await click(c, GOAL);
  await sleep(CHECK_WAIT_MS + 300);
  ok('a check that never ends is given up on: the row is added', (await board()).length === 1 && logs.some(l => l.event === 'daily_check_wait_timeout'));
  c.close();

  say(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { say('❌ crashed:', e.stack || e); process.exit(2); });
