#!/usr/bin/env node
// A daily give up that the server later corrects to a win must replace the
// result stored in the browser. Runs offline against its own server.js.
//
// Usage: node scripts/testCorrectedResult.js

const { startServer, engines, makeChecker } = require('./browserTestKit');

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
  await sleep(200);
  check('no page errors', errors.length === 0, errors);
  await ctx.close();
}

(async () => {
  const { check, report } = makeChecker();
  const server = await startServer();
  try {
    for (const e of await engines()) await run(e.browser, e.options, server.port, check, e.name);
  } finally {
    await engines.close();
    server.stop();
  }
  report();
})().catch((e) => { console.error(e); process.exit(1); });
