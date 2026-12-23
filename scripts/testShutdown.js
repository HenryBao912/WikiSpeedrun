#!/usr/bin/env node
// SIGTERM tests — run: node scripts/testShutdown.js
// No network: each case starts server.js as a real child process, preloading
// a stub `pg` and a fake Wikipedia, and sends it a real SIGTERM. ~15s.
//
//   1. Idle: exits 0 at once.
//   2. Busy: streams end, a click in flight gets its reply, a daily row that
//      waits on a late check is written before the pool closes, a second
//      SIGTERM changes nothing.
//   3. A database that hangs does not keep the process past the hard limit.
//   4. An init that is still writing results is waited for.
//   5. A winning click queued behind a slow one is written.
//   6. Results from a database outage are written although a click is stuck.
//   7. Requiring server.js, as scripts/ do, still lets the process exit.
//   8. railway.json lets the signal reach us, with enough time.
//
// --server <path/to/server.js> runs against another copy (next to index.html).

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const argi = process.argv.indexOf('--server');
const serverPath = path.resolve(argi >= 0 ? process.argv[argi + 1] : path.join(__dirname, '..', 'server.js'));
process.exitCode = 1; // until the summary: ending early must not look like a pass
const say = (...a) => process.stdout.write(a.join(' ') + '\n');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-shutdown-'));
const preload = path.join(dir, 'stub.js');
fs.writeFileSync(preload, `
const Module = require('module');
const https = require('https');
const { EventEmitter } = require('events');
const out = o => process.stdout.write(JSON.stringify(o) + '\\n');
const load = Module._load;
Module._load = function (request) {
  if (request !== 'pg') return load.apply(this, arguments);
  return { Pool: class {
    on() {}
    async end() { out({ event: 'stub_pool_end' }); }
    async query(sql, p) {
      await new Promise(r => setTimeout(r, 5)); // a round trip
      if (process.env.STUB_DB === 'down') throw new Error('ECONNREFUSED');
      // Down at boot, up at the first retry (or after STUB_FAILS tries), and slow to write.
      if (process.env.STUB_DB === 'late' && sql.includes('create table if not exists daily_results')
        && (this.tries = (this.tries || 0) + 1) <= (Number(process.env.STUB_FAILS) || 1)) {
        throw new Error('ECONNREFUSED');
      }
      if (!/insert into daily_results/.test(sql)) return { rows: [] };
      if (process.env.STUB_DB === 'hang') return new Promise(() => {});
      await new Promise(r => setTimeout(r, 400));
      out({ event: 'stub_write', name: p[2], won: p[4] });
      return { rows: [] };
    }
  } };
};
// Wikipedia: every page's link list is held for good; the rest answers.
// A test can answer one later: a "Page|Link" line on stdin.
const gates = new Map(); // page -> { links, waiting }
const gate = t => gates.get(t) || gates.set(t, { links: null, waiting: [] }).get(t);
if (process.env.STUB_GATE) process.stdin.on('data', d => {
  for (const line of String(d).split('\\n').filter(Boolean)) {
    const [page, link] = line.split('|');
    gate(page).links = [{ ns: 0, title: link }];
    gate(page).waiting.splice(0).forEach(f => f());
  }
});
https.get = function (url, opts, cb) {
  const p = Object.fromEntries(new URL(String(url)).searchParams);
  const req = new EventEmitter();
  req.setTimeout = () => req;
  req.destroy = () => req;
  const listing = p.prop === 'links' && !p.pltitles;
  const page = String(p.titles || '').replace(/_/g, ' ');
  const answer = () => {
    const res = new EventEmitter();
    Object.assign(res, { statusCode: 200, headers: {}, complete: true });
    cb(res);
    const title = String(p.titles || p.bltitle || '').replace(/_/g, ' ');
    res.emit('data', JSON.stringify(p.list === 'backlinks'
      ? { query: { backlinks: Array.from({ length: 20 }, (_, i) => ({ ns: 0, title: title + ' back ' + i })) } }
      : { query: { pages: { 1: { ns: 0, title, ...(listing && { links: gate(page).links }) } } } }));
    res.emit('end');
    req.emit('close');
  };
  if (!listing || gate(page).links) setTimeout(answer, 10);
  else gate(page).waiting.push(answer);
  return req;
};
`);
// Tells the test which port the system gave the child (PORT=0).
fs.appendFileSync(preload, `
const http = require('http');
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function (...args) {
  this.once('listening', () => out({ event: 'stub_listening', port: this.address().port }));
  return listen.apply(this, args);
};
`);
let port; // of the server the current case talks to
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const children = [];
function start(env = {}) {
  const child = spawn(process.execPath, ['-r', preload, serverPath], {
    env: { PATH: process.env.PATH, PORT: '0', DATABASE_URL: 'postgres://localhost/stub', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(child);
  const logs = [];
  let buf = '';
  child.stdout.on('data', d => {
    buf += d;
    const lines = buf.split('\n'); buf = lines.pop();
    for (const l of lines) { try { logs.push(JSON.parse(l)); } catch (_) { logs.push({ text: l }); } }
  });
  child.stderr.resume();
  const exited = new Promise(r => child.on('exit', (code, signal) => r({ code, signal, at: Date.now() })));
  const ready = (async () => {
    for (let i = 0; i < 400; i++, await sleep(50)) {
      const up = logs.find(l => l.event === 'stub_listening');
      if (up) { port = up.port; return; }
    }
    throw new Error('server did not start');
  })();
  return { child, logs, exited, ready };
}
// SIGTERM, then the exit or null after `limit`.
async function term(server, limit = 10_000) {
  const t0 = Date.now();
  server.child.kill('SIGTERM');
  const x = await Promise.race([server.exited, sleep(limit).then(() => null)]);
  return x && { ...x, ms: x.at - t0 };
}

function connect() {
  return new Promise((resolve, reject) => {
    const c = { events: [], ended: false };
    const req = http.get({ host: '127.0.0.1', port, path: '/events', agent: false }, res => {
      let buf = '';
      res.on('data', d => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i).trim(); buf = buf.slice(i + 2);
          if (!block.startsWith('data: ')) continue;
          c.events.push(JSON.parse(block.slice(6)));
          if (c.events.at(-1).type === 'connected') resolve(c);
        }
      });
      res.on('end', () => { c.ended = true; });
      res.on('error', () => {});
    });
    req.on('error', reject);
    c.close = () => req.destroy();
  });
}
function act(c, msg, agent) {
  const me = c.events.find(e => e.type === 'connected');
  return new Promise(done => {
    const r = http.request({ host: '127.0.0.1', port, path: '/action', method: 'POST', agent, headers: { 'X-Player-Id': me.playerId, 'X-Csrf-Token': me.csrfToken } }, res => {
      let body = '';
      res.on('data', d => body += d);
      res.on('end', () => done(JSON.parse(body)));
    });
    r.on('error', e => done({ error: e.code }));
    setTimeout(() => { done({ timedOut: true }); r.destroy(); }, 5000).unref();
    r.end(JSON.stringify(msg));
  });
}
async function startDaily(c, agent) {
  await act(c, { type: 'start_daily', name: 'Runner', anonId: 'v2-' + 'a'.repeat(32) }, agent);
  for (let i = 0; i < 100; i++, await sleep(50)) {
    const e = c.events.find(x => x.type === 'game_start');
    if (e) return e;
  }
  throw new Error('no game_start');
}

let pass = 0, fail = 0;
const ok = (label, cond) => { say((cond ? '  ✅ ' : '  ❌ ') + label); cond ? pass++ : fail++; };
const has = (server, event) => server.logs.find(l => l.event === event);

(async () => {
  say('── 1. Idle ──');
  let srv = start();
  await srv.ready;
  let x = await term(srv);
  ok(`exit 0 (${x?.code ?? x?.signal}) in ${x?.ms} ms`, x?.code === 0 && x.ms < 1500);
  ok('shutdown_start and shutdown_done are logged', !!has(srv, 'shutdown_start') && !!has(srv, 'shutdown_done'));

  say('── 2. Busy ──');
  srv = start();
  await srv.ready;
  const keepAlive = new http.Agent({ keepAlive: true });
  const a = await connect(), b = await connect(), gone = await connect();
  gone.close(); // sits in the disconnect grace
  const game = await startDaily(a, keepAlive);
  const reply = act(a, { type: 'navigate', article: (game.destination || game.pair?.destination).replace(/ /g, '_') }, keepAlive);
  await sleep(500); // the click is waiting on its check
  const stopping = term(srv);
  await sleep(100);
  srv.child.kill('SIGTERM');
  const answer = await reply;
  x = await stopping;
  ok(`exit 0 (${x?.code ?? x?.signal}) in ${x?.ms} ms`, x?.code === 0 && x.ms < 8000);
  ok('the click in flight got its reply', answer.ok === true);
  ok('the streams were ended', a.ended && b.ended);
  const names = srv.logs.map(l => l.event);
  ok('the waiting daily row was written, before the pool closed', names.includes('stub_write')
    && names.indexOf('stub_write') < names.indexOf('stub_pool_end'));
  const done = has(srv, 'shutdown_done');
  ok(`counts are logged (${JSON.stringify(has(srv, 'shutdown_start') && { sessions: has(srv, 'shutdown_start').sessions })})`,
    has(srv, 'shutdown_start')?.sessions === 3 && !!done && !done.timedOut);
  ok('one shutdown only', srv.logs.filter(l => l.event === 'shutdown_start').length === 1);
  keepAlive.destroy();

  say('── 3. A database that hangs ──');
  srv = start({ STUB_DB: 'hang' });
  await srv.ready;
  const c = await connect();
  const g = await startDaily(c);
  await act(c, { type: 'navigate', article: (g.destination || g.pair?.destination).replace(/ /g, '_') });
  x = await term(srv, 11_000);
  ok(`exit 0 at the hard limit (${x?.code ?? x?.signal}, ${x?.ms} ms)`, x?.code === 0 && x.ms > 7000 && x.ms < 9500);
  ok('logged as timed out', has(srv, 'shutdown_done')?.timedOut === true);

  say('── 4. SIGTERM while results from a database outage are being written ──');
  srv = start({ STUB_DB: 'late' });
  await srv.ready;
  for (const n of ['1', '2', '3']) {
    const p = await connect();
    await act(p, { type: 'start_daily', name: 'Runner ' + n, anonId: 'v2-' + n.repeat(32) });
    for (let i = 0; i < 100 && !p.events.some(e => e.type === 'game_start'); i++) await sleep(50);
    await act(p, { type: 'give_up_vote' });
  }
  for (let i = 0; i < 200 && !has(srv, 'stub_write'); i++) await sleep(50); // the retry is writing
  x = await term(srv);
  const written = srv.logs.filter(l => l.event === 'stub_write').length;
  ok(`exit 0 (${x?.code ?? x?.signal}) in ${x?.ms} ms`, x?.code === 0 && x.ms < 8000);
  ok(`all three rows are written before the pool closes (${written})`, written === 3
    && srv.logs.map(l => l.event).lastIndexOf('stub_write') < srv.logs.findIndex(l => l.event === 'stub_pool_end'));
  ok('and counted', has(srv, 'daily_results_loaded')?.saved === 3);

  say('── 5. SIGTERM between two slow clicks, the second one winning ──');
  srv = start({ STUB_GATE: '1' });
  await srv.ready;
  const d = await connect();
  const run = await startDaily(d);
  const spaced = t => t.replace(/_/g, ' ');
  const [from, to] = [run.origin || run.pair?.origin, run.destination || run.pair?.destination];
  act(d, { type: 'navigate', article: 'Middle' });
  await sleep(100);
  act(d, { type: 'navigate', article: to.replace(/ /g, '_') }); // queued behind it
  setTimeout(() => srv.child.stdin.write(`${spaced(from)}|Middle\n`), 2500);
  setTimeout(() => srv.child.stdin.write(`Middle|${spaced(to)}\n`), 4900);
  await sleep(400);
  x = await term(srv);
  ok(`exit 0 (${x?.code ?? x?.signal}) in ${x?.ms} ms`, x?.code === 0 && x.ms < 8000);
  const row = has(srv, 'stub_write');
  ok(`the win is in the table (won: ${row?.won})`, row?.won === true
    && srv.logs.indexOf(row) < srv.logs.findIndex(l => l.event === 'stub_pool_end'));

  say('── 6. SIGTERM long before the next database retry, with a click that stays stuck ──');
  srv = start({ STUB_DB: 'late', STUB_FAILS: '2' });
  await srv.ready;
  const early = await connect(), stuck = await connect();
  await startDaily(early);
  await act(early, { type: 'give_up_vote' });
  await act(stuck, { type: 'start_daily', name: 'Stuck', anonId: 'v2-' + 'b'.repeat(32) });
  for (let i = 0; i < 100 && !stuck.events.some(e => e.type === 'game_start'); i++) await sleep(50);
  // After the second failure the next try is 10 s away, later than the exit.
  const failures = () => srv.logs.filter(l => l.event === 'daily_results_init_failed').length;
  for (let i = 0; i < 200 && failures() < 2; i++) await sleep(50);
  act(stuck, { type: 'navigate', article: 'Middle' }); // its check never ends
  await sleep(200);
  ok('the table is not up yet', failures() === 2 && !has(srv, 'daily_results_loaded'));
  x = await term(srv);
  ok(`exit 0 (${x?.code ?? x?.signal}) in ${x?.ms} ms`, x?.code === 0 && x.ms < 8000);
  ok('the result played before is in the table', has(srv, 'stub_write')?.name === 'Runner');

  say('── 7. require() ──');
  const t0 = Date.now();
  const req = spawn(process.execPath, ['-r', preload, '-e', `require(${JSON.stringify(serverPath)})`], {
    env: { PATH: process.env.PATH, DATABASE_URL: 'postgres://localhost/stub', STUB_DB: 'down' }, stdio: 'ignore',
  });
  children.push(req);
  const code = await Promise.race([new Promise(r => req.on('exit', r)), sleep(8000).then(() => 'still running')]);
  ok(`the process ends by itself, database down (${code}, ${Date.now() - t0} ms)`, code === 0);

  say('── 8. railway.json ──');
  // npm doesn't pass SIGTERM on, and Railway's default is 0 s before SIGKILL.
  const { deploy } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'railway.json'), 'utf8'));
  const hard = Number(/SHUTDOWN_HARD_MS = (\d+)/.exec(fs.readFileSync(serverPath, 'utf8'))?.[1]);
  ok(`node is started directly (${deploy.startCommand})`, /^node /.test(deploy.startCommand));
  ok(`the platform waits longer (${deploy.drainingSeconds} s) than our hard limit (${hard} ms)`, deploy.drainingSeconds * 1000 > hard);

  say(`\n${pass} passed, ${fail} failed`);
})().catch(e => { say('❌ crashed:', e.stack || e); fail++; })
  .finally(() => {
    for (const ch of children) if (ch.exitCode === null && ch.signalCode === null) ch.kill('SIGKILL');
    process.exit(fail ? 1 : 0);
  });
