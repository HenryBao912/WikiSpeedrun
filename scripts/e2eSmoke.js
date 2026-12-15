#!/usr/bin/env node
// End-to-end smoke test for WikiSpeedrun against a running server.
// Drives the same API the browser client does: opens SSE, exchanges
// playerId + csrf, then runs a full single-player classic game — create
// room, pick random words via `?`, start game, navigate a couple articles,
// give up to exercise the game_over path. Asserts no unexpected errors
// and that key SSE events arrive in order.
//
// Usage: node scripts/e2eSmoke.js [--port 3000]

const crypto = require('crypto');
const http = require('http');
const https = require('https');

const PORT = (() => {
  const i = process.argv.indexOf('--port');
  return i >= 0 ? Number(process.argv[i + 1]) : 3000;
})();
const HOST = 'localhost';

function sseStream() {
  return new Promise((resolve, reject) => {
    const events = [];
    const listeners = [];
    const req = http.get({ host: HOST, port: PORT, path: '/events' }, res => {
      if (res.statusCode !== 200) {
        return reject(new Error(`SSE ${res.statusCode}`));
      }
      let buf = '';
      res.on('data', chunk => {
        buf += chunk.toString();
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of block.split('\n')) {
            if (line.startsWith('data: ')) {
              try {
                const msg = JSON.parse(line.slice(6));
                events.push(msg);
                listeners.forEach(l => l(msg));
              } catch { /* heartbeat comments etc. */ }
            }
          }
        }
      });
      res.on('error', reject);
      resolve({
        req, events,
        onMessage: fn => listeners.push(fn),
        waitFor: (matcher, timeoutMs = 8000) => new Promise((res, rej) => {
          const found = events.find(matcher);
          if (found) return res(found);
          const t = setTimeout(() => rej(new Error(`timeout waiting for matcher`)), timeoutMs);
          listeners.push(m => {
            if (matcher(m)) { clearTimeout(t); res(m); }
          });
        }),
        close: () => req.destroy(),
      });
    });
    req.on('error', reject);
  });
}

async function action(playerId, csrf, msg) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(msg);
    const req = http.request({
      host: HOST, port: PORT, path: '/action', method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'X-Player-Id': playerId,
        'X-Csrf-Token': csrf || '',
      },
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
        catch { resolve({ status: res.statusCode, body: data }); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// Fetch real outgoing mainspace links for a title straight from Wikipedia.
// The server now enforces move-legality (a navigate is only accepted if the
// target is an actual link of the current page), so the smoke test must walk
// real links rather than arbitrary article names. redirects=1: the walk often
// lands on a redirect (Spain's first link is "+34" → Telephone_numbers_in_
// Spain). Players see the target article and isLegalMove checks its links, so
// the redirect stub's own links ("+34" → Calling_code) are rejected.
function wikiLinks(title, lang = 'en') {
  return new Promise((resolve, reject) => {
    const u = `https://${lang}.wikipedia.org/w/api.php?action=query&format=json&redirects=1&` +
      `titles=${encodeURIComponent(title.replace(/ /g, '_'))}&prop=links&pllimit=100&plnamespace=0`;
    https.get(u, { headers: { 'User-Agent': 'WikiSpeedrun-e2e/1.0' } }, res => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => {
        try {
          const page = Object.values(JSON.parse(d).query.pages)[0];
          resolve((page.links || []).map(l => l.title));
        } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

function getJson(path, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: HOST, port: PORT, path, headers }, res => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

const pass = m => console.log(`  ✓ ${m}`);
const fail = m => { console.log(`  ✗ ${m}`); process.exitCode = 1; };

(async () => {
  console.log(`\nWikiSpeedrun e2e smoke @ ${HOST}:${PORT}\n`);

  console.log('[1] Open SSE stream...');
  const sse = await sseStream();
  const hello = await sse.waitFor(m => m.type === 'connected', 3000);
  if (!hello.playerId || !hello.csrfToken) {
    fail(`connect event missing playerId/csrfToken: ${JSON.stringify(hello)}`);
    sse.close(); return;
  }
  pass(`SSE connected, playerId=${hello.playerId.slice(0,8)}…, csrf=${hello.csrfToken.slice(0,6)}…`);
  const { playerId, csrfToken: csrf } = hello;

  console.log('\n[2] Create single-player classic room (no manual articles)...');
  const r1 = await action(playerId, csrf, {
    type: 'start_single',
    name: 'SmokeBot',
    mode: 'classic',
    lang: 'en',
    viewRange: [500000, 100000000],
  });
  if (r1.status !== 200 || !r1.body.ok) {
    fail(`start_single failed: ${r1.status} ${JSON.stringify(r1.body)}`);
    sse.close(); return;
  }
  pass(`start_single ok, room=${r1.body.code}`);

  console.log('\n[3] Wait for game_start event...');
  const gameStart = await sse.waitFor(m => m.type === 'game_start', 6000);
  if (!gameStart.origin || !gameStart.destination) {
    fail(`game_start missing origin/destination: ${JSON.stringify(gameStart)}`);
    sse.close(); return;
  }
  pass(`origin=${gameStart.origin}, destination=${gameStart.destination}, lang=${gameStart.lang}`);

  console.log('\n[4] Verify pool-based puzzle came through (server should not hit wiki live)...');
  // These are from the pool, so the destination should be canonical (pool has
  // resolveRedirect applied at gen time). Canonical pool titles use underscores
  // or are short single-word names.
  const destLooksCanonical = gameStart.destination.includes('_') || gameStart.destination.length < 30;
  if (!destLooksCanonical) fail(`dest title doesn't look canonical: "${gameStart.destination}"`);
  else pass(`dest title looks canonical: "${gameStart.destination}"`);

  console.log('\n[5] Navigate along REAL links from the origin, expect player_progress echoes...');
  // The server enforces move-legality, so we must follow actual outgoing links.
  // Fetch the origin's links, hop to one, then a link of that page.
  let current = gameStart.origin;
  let lastNavigated = null;
  for (let hop = 0; hop < 2; hop++) {
    const links = (await wikiLinks(current, gameStart.lang)).filter(t => !t.includes(':'));
    if (links.length === 0) { pass(`"${current}" is a dead-end; stopping nav walk`); break; }
    const next = links[0].replace(/ /g, '_');
    const r = await action(playerId, csrf, { type: 'navigate', article: next });
    if (r.status !== 200 || !r.body.ok) {
      fail(`legal navigate(${next}) from ${current} rejected: ${r.status} ${JSON.stringify(r.body)}`);
      sse.close(); return;
    }
    lastNavigated = next; current = next;
  }
  if (lastNavigated) {
    // Generous timeout: the server now validates each move by fetching the
    // current page's outgoing links (anti-cheat), so a cold-cache navigate
    // round-trip can take a few seconds against live Wikipedia.
    const progress = await sse.waitFor(m => m.type === 'player_progress' && m.currentArticle === lastNavigated, 8000);
    pass(`player_progress received for ${progress.currentArticle}, steps=${progress.steps}`);
  }

  console.log('\n[5b] Solo free play skips the move check (by design: no leaderboard, nobody to cheat)...');
  // server.js `needsMoveCheck`: solo non-daily rooms accept any article, which
  // saves the player the wait and Wikipedia the requests. Step [8b] checks
  // that a multiplayer room still rejects an illegal move.
  const solo = await action(playerId, csrf, { type: 'navigate', article: 'Zxqvwb_Not_A_Real_Linked_Article_98765' });
  if (!solo.body.ok) fail(`solo navigate rejected: ${JSON.stringify(solo.body)}`);
  else pass('solo navigate accepted without a move check');

  console.log('\n[6] Give up (single player → immediate game_over)...');
  const r2 = await action(playerId, csrf, { type: 'give_up_vote' });
  if (r2.status !== 200 || !r2.body.ok) {
    fail(`give_up_vote failed: ${r2.status} ${JSON.stringify(r2.body)}`);
    sse.close(); return;
  }
  const gameOver = await sse.waitFor(m => m.type === 'game_over', 3000);
  if (!gameOver.gaveUp) fail(`game_over.gaveUp should be true: ${JSON.stringify(gameOver)}`);
  else pass(`game_over received, gaveUp=true, ${gameOver.results.length} results`);

  console.log('\n[7] Test Fix 5: invalid viewRange is rejected silently (no crash)...');
  // This is a room-difficulty change; we need a room. We already have one.
  const r3 = await action(playerId, csrf, {
    type: 'set_difficulty',
    viewRange: [NaN, Infinity],
  });
  // Should succeed (returns ok) but internally reject → viewRange becomes null
  // OR it might not be a valid action type. Just check no 500.
  if (r3.status >= 500) fail(`bad viewRange crashed server: ${r3.status}`);
  else pass(`invalid viewRange handled cleanly (HTTP ${r3.status})`);

  console.log('\n[8] Test Fix 6: navigate_rejected should fire for wrong-state nav...');
  // Game is over now. Try to navigate — server should reject.
  const r4 = await action(playerId, csrf, { type: 'navigate', article: 'Mars' });
  if (r4.body.ok) fail(`navigate after game_over should be rejected, got ok:true`);
  else pass(`post-game navigate correctly rejected (ok:${r4.body.ok})`);

  console.log('\n[8b] Multiplayer anti-cheat: a real link is accepted, an illegal navigate rejected...');
  // Two fresh clients: a room needs 2 players to start, and multiplayer rooms
  // verify every move against the current page's links. The server lets a
  // move through when its check passes LEGAL_CHECK_DEADLINE_MS (3 s), so a
  // slow Wikipedia can make one try accept the illegal move. Each try uses a
  // new room; a broken anti-cheat accepts it every time, so 3 accepts fail.
  // The legal move goes first: an accepted illegal move would leave the
  // player on a fake article, where every later move is illegal.
  let cheatBlocked = false;
  for (let attempt = 1; attempt <= 3 && !cheatBlocked; attempt++) {
    const host = await sseStream();
    const guest = await sseStream();
    try {
      const hHello = await host.waitFor(m => m.type === 'connected', 3000);
      const gHello = await guest.waitFor(m => m.type === 'connected', 3000);
      const created = await action(hHello.playerId, hHello.csrfToken, { type: 'create_room', name: 'SmokeHost', lang: 'en' });
      const joined = created.body.ok && await action(gHello.playerId, gHello.csrfToken, { type: 'join_room', code: created.body.code, name: 'SmokeGuest' });
      const started = joined && joined.body.ok && await action(hHello.playerId, hHello.csrfToken, { type: 'start_game' });
      if (!started || !started.body.ok) {
        fail(`multiplayer room did not start: ${JSON.stringify({ created: created.body, joined: joined && joined.body, started: started && started.body })}`);
        break;
      }
      const mpStart = await host.waitFor(m => m.type === 'game_start', 15000);
      pass(`try ${attempt}: multiplayer room ${created.body.code} started: ${mpStart.origin} → ${mpStart.destination}`);
      const mpLinks = (await wikiLinks(mpStart.origin, 'en')).filter(t => !t.includes(':'));
      if (mpLinks.length) {
        const next = mpLinks[Math.floor(mpLinks.length / 2)].replace(/ /g, '_');
        const legal = await action(hHello.playerId, hHello.csrfToken, { type: 'navigate', article: next });
        if (!legal.body.ok) { fail(`legal multiplayer navigate(${next}) rejected: ${JSON.stringify(legal.body)}`); break; }
        pass(`legal multiplayer navigate accepted (${mpStart.origin} → ${next})`);
      }
      const cheat = await action(hHello.playerId, hHello.csrfToken, { type: 'navigate', article: 'Zxqvwb_Not_A_Real_Linked_Article_98765' });
      if (!cheat.body.ok && cheat.body.error === 'illegal_move') { pass('illegal navigate blocked with error=illegal_move'); cheatBlocked = true; }
      else if (!cheat.body.ok) { fail(`illegal navigate rejected but wrong reason: ${JSON.stringify(cheat.body)}`); break; }
      else if (attempt < 3) console.log(`  … try ${attempt}: illegal navigate accepted (check passed the 3 s deadline?); new room`);
      else fail(`illegal navigate was accepted in 3 rooms (anti-cheat broken): ${JSON.stringify(cheat.body)}`);
    } finally {
      host.close();
      guest.close();
    }
  }

  console.log('\n[8c] Daily leaderboard holds only results that were really played...');
  // Compares before and after, so it also works on a server with results.
  const { date } = await getJson('/daily');
  const anonId = `v2-${crypto.randomBytes(16).toString('hex')}`;
  const board = (id = anonId) => getJson(`/daily/leaderboard?date=${date}`, { 'X-Anon-Id': id });
  const before = (await board()).entries;
  const dailyPlayer = await sseStream();
  try {
    const dHello = await dailyPlayer.waitFor(m => m.type === 'connected', 3000);
    const began = await action(dHello.playerId, dHello.csrfToken, { type: 'start_daily', name: 'SmokeDaily', anonId });
    if (!began.body.ok) fail(`start_daily failed: ${JSON.stringify(began.body)}`);
    else {
      await dailyPlayer.waitFor(m => m.type === 'game_start', 15000);
      const during = (await board()).entries;
      if (during.length !== before.length) fail(`board went from ${before.length} to ${during.length} rows before the daily was finished`);
      else pass(`no row added before the daily is finished (${before.length} rows)`);
      await action(dHello.playerId, dHello.csrfToken, { type: 'give_up_vote' });
      await dailyPlayer.waitFor(m => m.type === 'game_over', 5000);
      const after = (await board()).entries;
      const mine = after.filter(e => e.isMe);
      if (before.length >= 25) console.log('  … skipped: the board is full, so a new row may not show. Use a fresh server.');
      else if (after.length !== before.length + 1) fail(`one finished daily changed the board from ${before.length} to ${after.length} rows`);
      else if (mine.length !== 1 || mine[0].name !== 'SmokeDaily') fail(`own row missing or wrong: ${JSON.stringify(mine)}`);
      else pass(`one finished daily added one row (${after.length} rows)`);
      if (after.some(e => 'fake' in e || 'anonId' in e)) fail('a row carries a `fake` or `anonId` field');
      else pass('no row carries a `fake` or `anonId` field');
    }
  } finally {
    dailyPlayer.close();
  }

  console.log('\n[8d] An old-format player id (public until Nov 2026) is not accepted...');
  // The game must still run: a tab on an old page sends such an id.
  const oldId = `old-${Date.now()}`;
  const oldIdBefore = (await board(oldId)).entries.length;
  const oldTab = await sseStream();
  try {
    const oHello = await oldTab.waitFor(m => m.type === 'connected', 3000);
    const began = await action(oHello.playerId, oHello.csrfToken, { type: 'start_daily', name: 'SmokeOldId', anonId: oldId });
    if (!began.body.ok) fail(`start_daily with an old id failed: ${JSON.stringify(began.body)}`);
    else {
      await oldTab.waitFor(m => m.type === 'game_start', 15000);
      await action(oHello.playerId, oHello.csrfToken, { type: 'give_up_vote' });
      await oldTab.waitFor(m => m.type === 'game_over', 5000);
      const rows = (await board(oldId)).entries;
      if (rows.some(e => e.isMe)) fail('an old id still owns a row');
      else if (oldIdBefore >= 25) console.log('  … skipped: the board is full, so the new row may not show. Use a fresh server.');
      else if (rows.length !== oldIdBefore + 1 || !rows.some(e => e.name === 'SmokeOldId')) fail('the result played with an old id is not on the board');
      else pass('the daily runs, but the old id owns no row');
    }
  } finally {
    oldTab.close();
  }

  console.log('\n[9] Close SSE cleanly...');
  sse.close();
  await new Promise(r => setTimeout(r, 200));
  pass(`disconnected`);

  console.log(`\n${process.exitCode ? '✗ Some checks FAILED' : '✓ All checks passed'}\n`);
})().catch(e => {
  console.error('Fatal:', e);
  process.exit(2);
});
