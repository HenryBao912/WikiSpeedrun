#!/usr/bin/env node
// A daily give up that the server later corrects to a win must replace the
// result stored in the browser. Runs offline against its own server.js:
// first with messages handed to the page, then end to end, with a real server
// that finds the win after the surrender.
//
// Usage: node scripts/testCorrectedResult.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { startServer, engines, makeChecker } = require('./browserTestKit');

process.exitCode = 1; // until the summary: ending early must not look like a pass
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function run(browser, options, port, check, engine) {
  console.log(engine);
  const ctx = await browser.newContext(options);
  await ctx.route('**/*', (route) => new URL(route.request().url()).host === `localhost:${port}` ? route.continue() : route.abort());
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`http://localhost:${port}/`, { waitUntil: 'domcontentloaded' });
  // Hands the page a game_over and reads back what it stored and shows.
  const over = (extra, path) => page.evaluate(([extra, path]) => {
    myPlayerId = 'p1';
    isSinglePlayer = true;
    currentGameMode = 'classic';
    gameDestination = 'Goal';
    const date = new Date().toISOString().slice(0, 10);
    handleServerMessage({
      type: 'game_over', mode: 'classic', daily: true, dailyMeta: { date, dailyNumber: 7 },
      results: [{ id: 'p1', name: 'P', path, time: 4000, distances: [] }], ...extra,
    });
    const state = loadDailyState();
    return { won: state.todayResult?.won, steps: state.todayResult?.steps, streak: state.streak, headline: document.querySelector('.cs-headline')?.textContent };
  }, [extra, path]);

  const lost = await over({ gaveUp: true }, ['Start', 'Middle']);
  check('the give up is stored as a loss', lost.won === false && lost.streak === 1, lost);
  const won = await over({ corrected: true, winner: 'P' }, ['Start', 'Middle', 'Goal']);
  check('the correction replaces it with the win', won.won === true && won.steps === 2, won);
  check('the streak is counted once', won.streak === 1, won);
  check('the result screen shows the win', won.headline === 'You made it!', won);
  // Back home, then the same message again (a reconnect resends it).
  await page.evaluate(() => showScreen('home'));
  const again = await over({ corrected: true, resume: true }, ['Start', 'Middle', 'Goal']);
  check('a repeat does not leave the screen the player is on', again.won === true
    && await page.evaluate(() => document.getElementById('home').classList.contains('active')), again);
  // A correction with fewer steps replaces a stored win; one with more doesn't.
  const longer = ['Start', 'Middle', 'Other', 'More', 'Goal'];
  const same = await over({ corrected: true }, longer);
  check('a win with more steps does not replace the stored one', same.steps === 2, same);
  const shorter = await over({ corrected: true }, ['Start', 'Goal']);
  check('a win with fewer steps does', shorter.won === true && shorter.steps === 1 && shorter.streak === 1, shorter);
  // The first game_over was lost with the connection: still on the game
  // screen, and the resend is already the corrected one.
  await page.evaluate(() => {
    localStorage.removeItem(DAILY_STORAGE_KEY);
    dailyResultRecorded = false;
    showScreen('game');
  });
  const missed = await over({ corrected: true, resume: true, winner: 'P' }, ['Start', 'Middle', 'Goal']);
  check('a missed first result: the correction is stored', missed.won === true && missed.steps === 2 && missed.streak === 1, missed);
  check('and the results screen opens', await page.evaluate(() => document.getElementById('results').classList.contains('active')));
  await sleep(200);
  check('no page errors', errors.length === 0, errors);
  await ctx.close();
}

// A server whose Wikipedia is this preload, told what to do over IPC.
const PRELOAD = `
const https = require('https');
const http = require('http');
const { EventEmitter } = require('events');
let goal = '', alias = '', holding = false, held = [];
process.on('message', (m) => {
  if (m.goal) { goal = m.goal; alias = 'Old name of ' + m.goal; }
  if (m.hold !== undefined) holding = m.hold;
  if (!holding) held.splice(0).forEach(f => f());
});
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function (...args) {
  this.once('listening', () => process.send({ port: this.address().port }));
  return listen.apply(this, args);
};
global.fetch = () => Promise.reject(new Error('offline test'));
https.get = (url, opts, cb) => {
  const p = Object.fromEntries(new URL(String(url)).searchParams);
  const title = String(p.titles || p.bltitle || '').replace(/_/g, ' ');
  const req = new EventEmitter();
  req.setTimeout = () => req;
  req.destroy = () => req;
  const page = (t, extra) => ({ query: { pages: { 1: { ns: 0, title: t, ...extra } } } });
  const body = () => {
    if (p.list === 'backlinks') return { query: { backlinks: Array.from({ length: 20 }, (_, i) => ({ ns: 0, title: title + ' back ' + i })) } };
    if (p.prop === 'links') {
      let links = title === 'Middle' ? [alias] : ['Middle'];
      if (p.pltitles) links = links.filter(l => l === p.pltitles.replace(/_/g, ' '));
      return page(title, { links: links.map(t => ({ ns: 0, title: t })) });
    }
    if (p.prop === 'redirects') return page(title, title === goal ? { redirects: [{ ns: 0, title: alias }] } : {});
    return page(title === alias ? goal : title);
  };
  const answer = () => {
    const res = new EventEmitter();
    Object.assign(res, { statusCode: 200, headers: {}, complete: true });
    cb(res);
    res.emit('data', JSON.stringify(body()));
    res.emit('end');
    req.emit('close');
  };
  if (holding && title === alias && !p.prop && !p.list) held.push(answer); else setTimeout(answer, 10);
  return req;
};
`;

async function startFakeWikiServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsr-e2e-'));
  const preload = path.join(dir, 'wiki.js');
  fs.writeFileSync(preload, PRELOAD);
  const child = spawn(process.execPath, ['-r', preload, 'server.js'], {
    cwd: path.join(__dirname, '..'), stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { ...process.env, PORT: '0', DATABASE_URL: '', DISCORD_WEBHOOK_URL: '', GA_MEASUREMENT_ID: '', GA_API_SECRET: '' },
  });
  const stop = () => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); };
  const port = await new Promise((resolve, reject) => {
    child.once('message', m => resolve(m.port));
    child.once('exit', code => reject(new Error(`server exited (${code})`)));
    setTimeout(() => reject(new Error('server did not start')), 15000).unref();
  }).catch((e) => { stop(); throw e; });
  return { port, send: m => child.send(m), stop };
}

async function endToEnd(browser, options, server, check, engine) {
  console.log(`${engine}, end to end`);
  const origin = `http://localhost:${server.port}`;
  const ctx = await browser.newContext(options);
  await ctx.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    const title = decodeURIComponent(url.pathname.split('/page/html/')[1] || '');
    if (!title) return route.abort();
    const goal = `Old name of ${server.goal}`;
    const next = title === 'Middle' ? goal : 'Middle';
    return route.fulfill({ contentType: 'text/html', headers: { 'access-control-allow-origin': '*' },
      body: `<p>Go to <a href="./${next.replace(/ /g, '_')}">${next}</a></p>` });
  });
  await ctx.addInitScript(() => localStorage.setItem('wsr_player_name', 'Runner'));
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
  server.goal = (await (await fetch(origin + '/daily')).json()).destination.replace(/_/g, ' ');
  server.send({ goal: server.goal, hold: true });
  const stored = () => page.evaluate(() => loadDailyState().todayResult);
  const link = (text) => page.locator('#wikiContent a', { hasText: text });
  await page.locator('button[onclick^="startDailyFromHome"]').click();
  await link('Middle').click();
  await link('Old name of').click(); // the winning click; its lookup is held
  await page.locator('.surrender-btn').click();
  await page.waitForSelector('#results.active');
  const lost = await stored();
  check('surrender first: the results screen and storage show a loss', lost?.won === false
    && await page.textContent('.cs-headline') === 'Wandered off course', lost);
  server.send({ hold: false });
  await page.waitForFunction(() => document.querySelector('.cs-headline')?.textContent === 'You made it!', null, { timeout: 5000 }).catch(() => {});
  const won = await stored();
  check('then the results screen shows the win', await page.textContent('.cs-headline') === 'You made it!');
  check('localStorage has the same win', won?.won === true && won.steps === 2, won);
  const rows = await page.evaluate(async () => (await (await fetch('/daily/leaderboard', {
    cache: 'no-store', headers: { 'X-Anon-Id': getOrCreateAnonId() } })).json()).entries);
  const mine = rows.filter(r => r.isMe);
  check('and so does /daily/leaderboard', mine.length === 1 && mine[0].won === true && mine[0].steps === won?.steps, rows);
  const shown = await page.waitForSelector('#dailyLbList .dr-row.you:not(.surrender) .dr-steps', { timeout: 5000 })
    .then(e => e.textContent(), () => null);
  check('the board on screen too', shown === '2 steps', shown);
  check('no page errors', errors.length === 0, errors);
  await ctx.close();
}

(async () => {
  const { check, report } = makeChecker();
  const server = await startServer();
  try {
    const list = await engines();
    for (const e of list) await run(e.browser, e.options, server.port, check, e.name);
    for (const e of list) {
      const real = await startFakeWikiServer(); // its own board each time
      try {
        await endToEnd(e.browser, e.options, real, check, e.name);
      } catch (err) {
        check(`${e.name} end to end ran`, false, err.message.split('\n')[0]);
      } finally {
        real.stop();
      }
    }
  } finally {
    await engines.close();
    server.stop();
  }
  report();
})().catch((e) => { console.error(e); process.exit(1); });
