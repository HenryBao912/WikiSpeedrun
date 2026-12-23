#!/usr/bin/env node
// Daily results when Postgres is down at boot — run: node scripts/testDailyRetry.js
// No network: server.js runs in this process with a stub `pg` whose table can
// be unreachable. Real retry timing (5 s, then 10 s), so ~16s.
//
//   1. The init is retried until it works, one run at a time.
//   2. What was played meanwhile is then written, without duplicate rows.
//   3. A stored first attempt wins over a later replay by the same id.
//
// --server <path/to/server.js> runs against another copy (next to index.html).

const fs = require('fs');
const path = require('path');
const Module = require('module');

const argi = process.argv.indexOf('--server');
const serverPath = path.resolve(argi >= 0 ? process.argv[argi + 1] : path.join(__dirname, '..', 'server.js'));
process.exitCode = 1; // until the summary: ending early must not look like a pass
const say = (...a) => process.stdout.write(a.join(' ') + '\n');
const sleep = ms => new Promise(r => setTimeout(r, ms));

process.env.DATABASE_URL = 'postgres://localhost/stub';
for (const k of ['DISCORD_WEBHOOK_URL', 'GA_MEASUREMENT_ID', 'GA_API_SECRET', 'RAILWAY_ENVIRONMENT']) delete process.env[k];

const today = new Date().toISOString().slice(0, 10);
const id = n => `v2-${String(n).padStart(32, '0')}`;
let down = true;
const table = new Map(); // "date|anon" -> row
const attempts = [];     // times of each "create table daily_results"
let inserts = 0;
const stored = (n, name, ts) => ({ date: today, anon_id: id(n), name, country: null, won: true, steps: 3, time_ms: '9000', closest_hops: 0, path: ['A', 'B'], ts: String(ts) });
table.set(`${today}|${id(1)}`, stored(1, 'first attempt', Date.now() - 3600e3));
const realLoad = Module._load;
Module._load = function (request) {
  if (request !== 'pg') return realLoad.apply(this, arguments);
  return { Pool: class {
    on() {}
    async end() {}
    async query(sql, p) {
      if (/create table if not exists daily_results/.test(sql)) attempts.push(Date.now());
      await sleep(50);
      if (down) throw new Error('ECONNREFUSED');
      if (/from daily_results/.test(sql)) return { rows: [...table.values()] };
      if (/insert into daily_results/.test(sql)) {
        if (p[1] === id(4)) throw new Error('insert refused');
        inserts++;
        const key = `${p[0]}|${p[1]}`;
        if (!table.has(key)) table.set(key, { date: p[0], anon_id: p[1], name: p[2] });
        else if (/update set name/.test(sql)) table.get(key).name = p[2];
      }
      return { rows: [] };
    }
  } };
};
const logs = [];
console.log = (line) => { try { logs.push(JSON.parse(line)); } catch (_) {} };
console.error = () => {};

const internals = ['addLeaderboardEntry', 'dailyLeaderboards', 'initDailyResults', 'persistDailyName'];
function load(suffix) {
  const src = fs.readFileSync(serverPath, 'utf8').replace(/^module\.exports = \{/m, 'module.exports = {\n' +
    internals.map(n => `  ${n}: typeof ${n} === 'undefined' ? undefined : ${n},`).join('\n'));
  const tmp = path.join(path.dirname(serverPath), `_testDailyRetry_patched_${process.pid}${suffix}.cjs`);
  fs.writeFileSync(tmp, src);
  try { return require(tmp); } finally { fs.unlinkSync(tmp); }
}

let pass = 0, fail = 0;
const ok = (label, cond) => { say((cond ? '  ✅ ' : '  ❌ ') + label); cond ? pass++ : fail++; };
const entry = (n, name) => ({ anonId: id(n), name, country: null, won: false, steps: 1, timeMs: 100, closestHops: 2, path: ['A'], ts: Date.now() });

(async () => {
  const s = load('');
  await sleep(300);
  say('── Down at boot ──');
  s.addLeaderboardEntry(today, entry(1, 'replay'));
  s.addLeaderboardEntry(today, entry(2, 'played while down'));
  s.addLeaderboardEntry(today, entry(3, 'no name yet'));
  s.addLeaderboardEntry(today, entry(4, 'refused by the database'));
  const third = s.dailyLeaderboards.get(today).find(e => e.anonId === id(3));
  third.name = 'named while down';
  s.persistDailyName(today, third);
  ok('nothing is written while the table is unreachable', inserts === 0);

  await sleep(5300); // the first retry, still down
  down = false;
  ok(`retried after about 5 s (${attempts[1] ? attempts[1] - attempts[0] : '-'} ms)`, attempts.length === 2 && Math.abs(attempts[1] - attempts[0] - 5050) < 600);
  await sleep(10_200);
  ok(`then after about 10 s (${attempts[2] ? attempts[2] - attempts[1] : '-'} ms)`, attempts.length === 3 && Math.abs(attempts[2] - attempts[1] - 10050) < 600);
  await sleep(300);
  const board = s.dailyLeaderboards.get(today) || [];
  ok(`what was played meanwhile is in the table (${table.size} rows, ${inserts} inserts)`, table.size === 3 && inserts === 2);
  ok('with the late name', table.get(`${today}|${id(3)}`)?.name === 'named while down');
  ok('the stored first attempt wins over the replay', board.length === 4 && board.find(e => e.anonId === id(1))?.name === 'first attempt'
    && table.get(`${today}|${id(1)}`).name === 'first attempt');
  const loaded = logs.find(l => l.event === 'daily_results_loaded');
  ok(`only writes that succeeded are counted as saved (${loaded?.saved} saved, ${loaded?.failed} failed)`, loaded?.saved === 2 && loaded?.failed === 1);
  await s.initDailyResults?.();
  ok('once ready it does not run again', attempts.length === 3);

  say('── Backoff and one run at a time ──');
  down = true;
  const s2 = load('_b'); // its boot attempt fails
  await sleep(300);
  const n = attempts.length;
  await Promise.all([s2.initDailyResults(), s2.initDailyResults(), s2.initDailyResults()]);
  ok(`three calls at once start one run (${attempts.length - n})`, attempts.length - n === 1);
  for (let i = 0; i < 4; i++) await s2.initDailyResults();
  const waits = logs.filter(l => l.event === 'daily_results_init_failed').map(l => l.retryMs).slice(-6);
  ok(`waits double to at most 60 s (${waits.join(', ')})`, waits.join() === '5000,10000,20000,40000,60000,60000');

  say(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { say('❌ crashed:', e.stack || e); process.exit(2); });
