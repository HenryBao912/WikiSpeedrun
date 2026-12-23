#!/usr/bin/env node
// The article boxes' suggestion lists must never stand between the player and
// Start!. Runs offline (every Wikipedia request is answered here) against its
// own server.js.
//
// Usage: node scripts/testSuggestions.js

const { startServer, engines, makeChecker } = require('./browserTestKit');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const SP_START = '#spRoundWordsSection > button';

async function newPlayer(browser, options, port, net) {
  const ctx = await browser.newContext(options);
  await ctx.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.host === `localhost:${port}`) return route.continue();
    if (url.pathname === '/w/api.php') {
      const q = url.searchParams.get('search');
      net.searches.push(q);
      await sleep(net.delay[q] || 0);
      const titles = [1, 2, 3, 4, 5].map(n => `${q} result ${n}`);
      return route.fulfill({ json: [q, titles], headers: { 'access-control-allow-origin': '*' } });
    }
    if (url.pathname.startsWith('/api/rest_v1/page/html/')) {
      return route.fulfill({ body: '<p>Article <a href="./Alpha">Alpha</a></p>', contentType: 'text/html', headers: { 'access-control-allow-origin': '*' } });
    }
    return route.abort();
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(4000);
  page.on('pageerror', (e) => net.errors.push(e.message));
  await page.goto(`http://localhost:${port}/`, { waitUntil: 'domcontentloaded' });
  return { ctx, page };
}

const open = (page) => page.evaluate(() => [...document.querySelectorAll('.autocomplete-list.show')].map(l => l.id));
const shown = (page, id) => page.waitForSelector(`#${id}.show .autocomplete-item`, { timeout: 2000 }).then(() => true, () => false);
const value = (page, id) => page.$eval('#' + id, e => e.value);
// Is the element what a tap on its centre would hit?
const onTop = (page, sel) => page.$eval(sel, (el) => {
  el.scrollIntoView({ block: 'center' });
  const r = el.getBoundingClientRect();
  return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === el;
});
// Type into a box and wait for its list.
async function suggest(page, id, text) {
  await page.click('#' + id);
  await page.locator('#' + id).pressSequentially(text);
  return shown(page, 'ac' + id[0].toUpperCase() + id.slice(1));
}

async function run(browser, options, port, check, engine) {
  const net = { searches: [], delay: {}, errors: [] };
  const { ctx, page } = await newPlayer(browser, { ...options, hasTouch: true }, port, net);
  const step = async (name, fn) => {
    try { await fn(); } catch (e) { check(name + ' ran', false, e.message.split('\n')[0]); }
    // Leave nothing open or focused for the next step.
    await page.evaluate(() => {
      document.activeElement?.blur();
      document.querySelectorAll('.autocomplete-list').forEach(l => l.classList.remove('show'));
    });
    net.delay = {};
    await sleep(50);
  };
  await page.evaluate(() => showScreen('sp-setup'));

  await step('closing', async () => {
    check('a list opens while typing', await suggest(page, 'spRwOrigin', 'Mo'));
    check('open list leaves Start! uncovered (first box)', await onTop(page, SP_START));
    await page.keyboard.press('Tab');
    check('closes when the box loses focus', !(await open(page)).includes('acSpRwOrigin'), await open(page));

    await suggest(page, 'spRwDest', 'Mo');
    check('open list leaves Start! uncovered (last box)', await onTop(page, SP_START));
    await page.keyboard.press('Escape');
    check('closes on Escape', (await open(page)).length === 0, await open(page));

    // As on iOS: a tap on plain text, with the field still focused.
    await suggest(page, 'spRwDest', 'Ma');
    await page.dispatchEvent('#sp-setup .setup-title', 'pointerdown');
    const stillFocused = await page.evaluate(() => document.activeElement.id === 'spRwDest');
    check('closes on a tap outside, without a blur', stillFocused && (await open(page)).length === 0, await open(page));

    await suggest(page, 'spRwDest', 'Me');
    await page.evaluate(() => showScreen('home'));
    check('closes when the screen changes', (await open(page)).length === 0, await open(page));
    await page.evaluate(() => showScreen('sp-setup'));
  });

  await step('late answers', async () => {
    const late = async (text, after) => {
      net.delay = { [text]: 500 };
      await page.click('#spRwDest');
      await page.locator('#spRwDest').fill(text);
      await sleep(300); // past the debounce: the request is on its way
      await after();
      await sleep(500);
      return (await open(page)).length === 0;
    };
    check('a late answer does not reopen after leaving the box', await late('Left', () => page.keyboard.press('Tab')));
    check('a late answer does not reopen after Escape', await late('Esc', () => page.keyboard.press('Escape')));
    check('no list for text that changed without typing', await late('Dice', () => page.$eval('#spRwDest', e => { e.value = 'Rolled'; })));

    net.delay = { Sl: 600 };
    await page.click('#spRwDest');
    await page.locator('#spRwDest').fill('Sl');
    await sleep(300);
    await page.locator('#spRwDest').fill('Slow');
    await sleep(700);
    const first = await page.$eval('#acSpRwDest', l => l.textContent);
    check('an older answer does not replace a newer one', first.startsWith('Slow result'), first.slice(0, 30));

    await page.evaluate(() => document.activeElement.blur());
    const before = net.searches.length;
    await page.click('#spRwDest');
    await page.locator('#spRwDest').fill('Quick');
    await page.keyboard.press('Escape');
    await sleep(400);
    check('closing cancels the pending request', net.searches.length === before, net.searches.slice(before));
  });

  await step('choosing', async () => {
    await suggest(page, 'spRwOrigin', 'Pi');
    await page.click('#acSpRwOrigin .autocomplete-item:nth-child(2)');
    check('a suggestion can be chosen with the mouse', await value(page, 'spRwOrigin') === 'Pi result 2' && (await open(page)).length === 0, await value(page, 'spRwOrigin'));
    await suggest(page, 'spRwDest', 'Mo');
    await page.tap('#acSpRwDest .autocomplete-item:nth-child(3)');
    check('a suggestion can be chosen by touch', await value(page, 'spRwDest') === 'Mo result 3' && (await open(page)).length === 0, await value(page, 'spRwDest'));
  });

  // Real touch input needs the Chrome protocol; Playwright's WebKit has none.
  if (engine === 'chromium') {
    await step('touch scroll', async () => {
      await suggest(page, 'spRwDest', 'Sc');
      await page.$eval('#acSpRwDest', l => { l.style.maxHeight = '80px'; l.scrollIntoView({ block: 'center' }); });
      const box = await page.locator('#acSpRwDest').boundingBox();
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Input.synthesizeScrollGesture', {
        x: box.x + box.width / 2, y: box.y + box.height - 10, yDistance: -60, gestureSourceType: 'touch', speed: 400,
      });
      await sleep(200);
      const top = await page.$eval('#acSpRwDest', l => l.scrollTop);
      check('scrolling a list by touch neither chooses nor closes', top > 0 && await value(page, 'spRwDest') === 'Sc' && (await open(page)).includes('acSpRwDest'), [top, await value(page, 'spRwDest'), await open(page)]);
      await page.$eval('#acSpRwDest', l => { l.style.maxHeight = ''; });
    });
  }

  await step('tri boxes', async () => {
    await page.evaluate(() => setSinglePlayerMode('tri'));
    for (const n of [1, 2, 3]) {
      const opened = await suggest(page, 'spRwTarget' + n, 'Tr');
      const clear = await onTop(page, SP_START);
      await page.keyboard.press('Tab');
      check(`tri box ${n}: opens, leaves Start! uncovered, closes`, opened && clear && (await open(page)).length === 0, [opened, clear, await open(page)]);
    }
    await page.evaluate(() => setSinglePlayerMode('classic'));
  });

  await step('one click start', async () => {
    await suggest(page, 'spRwOrigin', 'Pizza');
    await suggest(page, 'spRwDest', 'Moon');
    // No scripted scrolling or dismissing: just the player's one click.
    await page.click(SP_START);
    const started = await page.waitForSelector('#game.active', { timeout: 15000 }).then(() => true, () => false);
    check('one click on Start! starts a solo game', started && (await open(page)).length === 0);
  });
  await ctx.close();

  // ── Lobby: a host and a guest ──
  const host = await newPlayer(browser, options, port, net);
  const guest = await newPlayer(browser, options, port, net);
  try {
    await host.page.evaluate(() => showScreen('mp-setup'));
    await host.page.fill('#mpName', 'Host');
    await host.page.click('#mpActionsRow .btn');
    await host.page.waitForSelector('#lobby.active');
    const code = await host.page.textContent('#codeText');
    await guest.page.evaluate(() => showScreen('mp-setup'));
    await guest.page.fill('#mpName', 'Guest');
    await guest.page.fill('#mpRoomCode', code.trim());
    await guest.page.waitForSelector('#lobby.active');
    await host.page.waitForSelector('#mpStartBtn:visible');

    check('lobby: a list opens for the host', await suggest(host.page, 'rwDest', 'Ho'));
    check('lobby: open list leaves Start! uncovered', await onTop(host.page, '#mpStartBtn'));
    const guestState = await guest.page.evaluate(() => [...document.querySelectorAll('#roundWordsInputs input')].map(i => i.disabled));
    const dice = await guest.page.locator('#roundWordsInputs .rw-random-btn:visible').count();
    check('guest: boxes disabled, no dice, no list', guestState.every(Boolean) && guestState.length === 2 && dice === 0 && (await open(guest.page)).length === 0, [guestState, dice]);

    await host.page.click('#rwRandOrigin');
    await host.page.waitForFunction(() => document.getElementById('rwOrigin').value);
    check('dice fills the box with no list left open', (await open(host.page)).length === 0, await open(host.page));
    const word = await value(host.page, 'rwOrigin');
    const synced = await guest.page.waitForFunction(w => document.getElementById('rwOrigin').value === w, word, { timeout: 2000 }).then(() => true, () => false);
    check('guest sees the dice word', synced, word);

    await suggest(host.page, 'rwOrigin', 'Pizza');
    await suggest(host.page, 'rwDest', 'Moon');
    await host.page.click('#mpStartBtn');
    const both = await Promise.all([host, guest].map(p => p.page.waitForSelector('#game.active', { timeout: 15000 }).then(() => true, () => false)));
    check('one click on Start! starts the lobby game', both.every(Boolean) && (await open(host.page)).length === 0, both);
  } catch (e) {
    check('lobby ran', false, e.message.split('\n')[0]);
  }
  await host.ctx.close();
  await guest.ctx.close();
  check('no page errors', net.errors.length === 0, net.errors);
}

(async () => {
  const server = await startServer();
  const { check, report } = makeChecker();
  try {
    for (const { name, browser, options } of await engines()) {
      console.log(`\n${name}`);
      try { await run(browser, options, server.port, check, name); }
      catch (e) { check('run completed', false, e.message.split('\n')[0]); }
    }
  } finally {
    await engines.close();
    server.stop();
  }
  report();
})().catch((e) => { console.error(e); process.exit(1); });
