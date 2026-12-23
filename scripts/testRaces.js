#!/usr/bin/env node
// Clicks against everything that can happen while they are being checked —
// run: node scripts/testRaces.js. No network (see wikiTestKit.js). ~30s.
//
// Give up, leave, undo, play again, another player winning, and tri targets
// found out of order.
//
// --server <path/to/server.js> runs against another copy (next to index.html).

const { s, say, sleep, ok, results, start, fresh, release, releaseOnly, holdIf, linkHold, connect, startDaily, click, board,
  links, redirects, logs, spaced, id, ORIGIN, GOAL, ALIAS, GRACE_MS } = require('./wikiTestKit');

const lookupHold = title => p => (!p.list && !p.prop && spaced(p.titles) === title) || p.prop === 'redirects';
const win = rows => rows.length === 1 && rows[0].won === true;
const show = rows => JSON.stringify(rows.map(r => [r.won, r.steps]));
const overs = c => c.events.filter(e => e.type === 'game_over');
const u = t => t.replace(/ /g, '_');

// A daily at "Middle", one click from the goal by way of a redirect.
// A second old name of the destination; known from the start, so the
// destination's alias list (cached for the whole run) holds both.
const ALIAS2 = `Older name of ${GOAL}`;
redirects.set(ALIAS2, GOAL);
async function atMiddle(n, hold) {
  await fresh();
  holdIf(hold);
  const c = await startDaily(id(n));
  await click(c, 'Middle');
  return c;
}
// Two players in one room, round on.
async function room(mode, words) {
  const a = await connect(), b = await connect();
  const made = await a.act({ type: 'create_room', name: 'A' });
  await b.act({ type: 'join_room', name: 'B', code: made.code });
  await a.act({ type: 'set_mode', mode });
  await go(a, b, words);
  return [a, b];
}
async function go(a, b, words) {
  a.events.length = 1; b.events.length = 1; // keep 'connected'
  await a.act({ type: 'start_game', ...words });
  if (!await a.waitFor('game_start')) throw new Error('no game_start');
  await sleep(150);
}

(async () => {
  await start();
  links.set(ORIGIN, ['Middle', GOAL]);
  links.set('Middle', ['Far', ALIAS, GOAL]);
  redirects.set(ALIAS, GOAL);
  redirects.set('Alias middle', 'Middle');

  say('── Surrender after clicks that are still being checked ──');
  let c = await atMiddle(1, lookupHold(ALIAS));
  let pending = click(c, ALIAS);
  await sleep(300);
  let surrender = c.act({ type: 'give_up_vote' });
  await sleep(300);
  await release();
  await Promise.all([pending, surrender]);
  let rows = await board();
  ok(`win check in time: the click wins (${show(rows)})`, win(rows) && rows[0].steps === 2);
  ok('one result, a win, no correction', overs(c).length === 1 && !overs(c)[0].gaveUp && !overs(c)[0].corrected);

  await fresh();
  holdIf(linkHold(ORIGIN));
  c = await startDaily(id(2));
  const first = click(c, 'Middle'); // its check outlasts the deadline
  await sleep(100);
  const second = click(c, GOAL); // the winning click, queued behind it
  await sleep(100);
  surrender = c.act({ type: 'give_up_vote' });
  const twice = c.act({ type: 'give_up_vote' });
  await Promise.all([first, second, surrender, twice]);
  await release();
  rows = await board();
  ok(`a queued winning click still wins (${show(rows)})`, win(rows) && rows[0].steps === 2);
  ok('and the surrender finds a finished race', (await second).ok === true && (await surrender).error === 'not_started' && overs(c).length === 1);

  c = await atMiddle(11, lookupHold(ALIAS));
  pending = click(c, ALIAS);
  await sleep(100);
  await Promise.all([pending, c.act({ type: 'give_up_vote' }), c.act({ type: 'give_up_vote' })]);
  await c.waitFor('game_over');
  await sleep(100); // the event stream can trail the reply
  ok('a second press on Surrender is harmless', overs(c).length === 1 && overs(c)[0].gaveUp === true && (await board()).length === 0);
  await release();
  rows = await board();
  ok(`a late answer still corrects it (${show(rows)})`, win(rows) && overs(c).length === 2 && overs(c)[1].corrected === true);

  c = await atMiddle(12, lookupHold(ALIAS));
  pending = click(c, ALIAS);
  await sleep(300);
  await c.act({ type: 'start_single', name: 'S' }); // leaves the daily room
  await release();
  await pending;
  rows = await board();
  ok(`leaving while the click is checked: still the win (${show(rows)})`, win(rows));

  say('── Two winning lookups, either order ──');
  links.set(GOAL, [ALIAS2]);
  const lookup = title => p => !p.list && !p.prop && spaced(p.titles) === title;
  for (const [n, order, label] of [[13, [ALIAS, ALIAS2], 'earlier step first'], [14, [ALIAS2, ALIAS], 'later step first']]) {
    const asked = new Set();
    c = await atMiddle(n, p => {
      for (const t of [ALIAS, ALIAS2]) if (lookup(t)(p)) { asked.add(t); return true; }
      return p.prop === 'redirects';
    });
    await click(c, ALIAS);
    await click(c, ALIAS2);
    await c.act({ type: 'give_up_vote' });
    for (const title of order) await releaseOnly(lookup(title));
    await release();
    rows = await board();
    const last = overs(c).at(-1);
    ok(`${label}: both clicks needed a lookup`, asked.size === 2);
    ok(`${label}: the earlier win stands (${show(rows)}, ${last.results[0].path.length} pages)`,
      win(rows) && rows[0].steps === 2 && last.results[0].path.length === 3);
  }
  c = await atMiddle(15, lookupHold(ALIAS));
  await click(c, ALIAS);
  await click(c, GOAL); // wins in the normal way, one step later
  await c.waitFor('game_over');
  ok('a normal win first', overs(c).length === 1 && overs(c)[0].results[0].path.length === 4);
  await release();
  await sleep(100);
  rows = await board();
  ok(`then an earlier step is confirmed: board and browser agree (${show(rows)})`,
    win(rows) && rows[0].steps === 2 && overs(c).at(-1).corrected === true && overs(c).at(-1).results[0].path.length === 3);
  links.delete(GOAL);

  say('── Leaving gives the same row as staying ──');
  const row = async (n, giveUp, leave) => {
    const p = await atMiddle(n, lookupHold(ALIAS));
    await click(p, ALIAS);
    if (giveUp) await p.act({ type: 'give_up_vote' });
    if (leave) { p.close(); await sleep(GRACE_MS + 300); }
    await release();
    const r = await board();
    p.close();
    return r.map(e => ({ won: e.won, steps: e.steps, path: e.path }));
  };
  const stayed = await row(3, false, false);
  ok(`stayed: a win (${show(stayed)})`, win(stayed));
  const left = await row(4, false, true);
  ok(`left before the lookup ended: the same (${show(left)})`, JSON.stringify(left) === JSON.stringify(stayed));
  const gaveUpAndLeft = await row(5, true, true);
  ok(`gave up and left: the same (${show(gaveUpAndLeft)})`, JSON.stringify(gaveUpAndLeft) === JSON.stringify(stayed));
  c = await atMiddle(6, lookupHold(ALIAS));
  await click(c, ALIAS);
  await c.act({ type: 'give_up_vote' });
  await c.act({ type: 'back_to_lobby' });
  await c.act({ type: 'play_again' });
  await release();
  rows = await board();
  ok(`back to the lobby and play again while pending: still the win (${show(rows)})`, win(rows) && overs(c).length === 1);

  say('── Undo ──');
  c = await atMiddle(7, lookupHold(ALIAS));
  await click(c, ALIAS);
  await c.act({ type: 'navigate_undo', article: u(ALIAS) });
  await sleep(500);
  const again = Date.now();
  await click(c, ALIAS);
  await release();
  let over = await c.waitFor('game_over');
  ok(`the same link again is timed at the second click (${over?.results[0].time} ms)`, over?.results[0].time > 3000 && over.results[0].time < Date.now() - again + 4000 && over.results[0].path.length === 3);
  await fresh();
  holdIf(linkHold(ORIGIN));
  c = await startDaily(id(8));
  await click(c, 'Not linked');
  await c.act({ type: 'navigate_undo', article: 'Not_linked' });
  await click(c, GOAL);
  await release();
  rows = await board();
  ok(`an illegal verdict after the undo does not void the run (${show(rows)})`, win(rows) && !logs.some(l => l.event === 'daily_result_voided'));

  say('── One deadline, cached answers ──');
  c = await atMiddle(9, () => false);
  await click(c, ALIAS); // the lookup's answer is now cached
  await fresh();
  holdIf(() => false);
  c = await startDaily(id(10));
  await click(c, 'Middle');
  await sleep(200);
  s.linkCache.clear();
  holdIf(linkHold('Middle'));
  const cached = await click(c, ALIAS);
  ok(`a cached redirect wins at once with no time left (${cached.ms} ms)`, cached.ms < 3300 && !!await c.waitFor('game_over', 100));

  const classic = { origin: u(ORIGIN), destination: u(GOAL) };
  say('── Two players in one room ──');
  await fresh();
  let [a, b] = await room('classic', classic);
  await click(a, 'Middle');
  holdIf(lookupHold(ALIAS));
  await click(a, ALIAS);
  await click(b, GOAL);
  over = await b.waitFor('game_over');
  await release();
  ok('a late redirect after the other player won changes nothing', over?.winner === 'B' && overs(a).length === 1 && overs(b).length === 1);

  say('── Play again during a pending check ──');
  await go(a, b, classic);
  holdIf(lookupHold('Alias middle'));
  pending = click(a, 'Alias middle'); // legal, once the lookup answers
  await sleep(200);
  await click(b, GOAL);
  await b.waitFor('game_over');
  await a.act({ type: 'play_again' });
  await go(a, b, classic);
  await release();
  const answer = await pending;
  await a.act({ type: 'give_up_vote' });
  await b.act({ type: 'give_up_vote' });
  over = await a.waitFor('game_over');
  const mine = over?.results.find(r => r.name === 'A');
  ok(`the old click does not land in the new round (${answer.error}, ${mine?.path.length} page)`, mine?.path.length === 1 && answer.ok === false);

  say('── A click queued across a restart ──');
  await fresh();
  [a, b] = await room('classic', classic);
  holdIf(lookupHold('Alias middle'));
  pending = click(a, 'Alias middle');
  await sleep(100);
  const queued = click(a, GOAL);
  await sleep(100);
  await click(b, GOAL);
  await b.waitFor('game_over');
  await a.act({ type: 'play_again' });
  await go(a, b, classic);
  await release();
  await pending;
  const stale = await queued;
  ok(`it is refused, not played in the new round (${stale.error || 'accepted'})`, stale.error === 'not_started' && overs(a).length === 0);
  const fast = await Promise.all([click(a, 'Middle'), click(a, 'Far')]);
  ok('two fast clicks both count', fast.every(x => x.ok));
  await a.act({ type: 'navigate_undo', article: 'Far' });
  const after = await click(a, GOAL);
  await a.waitFor('game_over');
  ok('undo, then a click', after.ok && overs(a)[0].results.find(x => x.name === 'A').path.length === 3);
  await a.act({ type: 'play_again' });
  await go(a, b, classic);
  ok('the first click of a round', (await click(a, 'Middle')).ok === true);

  say('── Surrender elsewhere stays immediate ──');
  await fresh();
  [a, b] = await room('classic', classic);
  holdIf(lookupHold('Alias middle'));
  pending = click(a, 'Alias middle');
  await sleep(200);
  let t = Date.now();
  await Promise.all([a.act({ type: 'give_up_vote' }), b.act({ type: 'give_up_vote' })]);
  ok(`multiplayer (${Date.now() - t} ms)`, Date.now() - t < 1000 && !!await a.waitFor('game_over', 200));
  await pending;
  await release();

  say('── Marathon ──');
  await fresh();
  const m = await connect();
  await m.act({ type: 'start_single', name: 'M', mode: 'marathon' });
  const began = await m.waitFor('game_start', 8000);
  if (began) {
    await sleep(200);
    const two = await Promise.all([click(m, 'Filler'), click(m, 'Filler two')]);
    ok('fast clicks count', two.every(x => x.ok));
  } else ok('marathon started', false);

  say('── Tri: a target found late ──');
  const [BEE, CEE, AB] = ['Bee', 'Cee', 'Alias bee'];
  redirects.set(AB, BEE);
  links.set('Start page', ['Aye']);
  links.set('Aye', [AB]);
  links.set(AB, [CEE]);
  links.set(BEE, [CEE]);
  links.set(CEE, ['Dee']);
  const tri = { targets: ['Start_page', BEE, CEE] };
  await fresh();
  [a, b] = await room('tri', tri);
  await click(a, 'Aye');
  holdIf(lookupHold(AB));
  await click(a, AB);
  await sleep(100);
  await click(a, CEE); // reached after Bee, known before it
  await click(a, 'Dee');
  await release();
  over = await a.waitFor('game_over');
  let r = over?.results.find(x => x.name === 'A');
  ok(`the win is at the last target's step (${r?.path.join(' > ')})`, r?.path.join() === `Start_page,Aye,Alias_bee,Cee`);
  ok(`visited is in path order (${r?.visited.join()})`, r?.visited.join() === 'Start_page,Bee,Cee');
  ok(`timed at that click (${r?.time} ms)`, r?.time > 3000);
  await fresh();
  [a, b] = await room('tri', tri);
  await click(a, 'Aye');
  holdIf(lookupHold(AB));
  await click(a, AB);
  await release();
  const hit = a.events.find(e => e.type === 'checkpoint_reached');
  ok(`a late target that completes nothing is a checkpoint (${hit?.visited.join()})`, hit?.article === BEE && hit.visited.join() === 'Start_page,Bee' && overs(a).length === 0);
  await click(a, CEE);
  over = await a.waitFor('game_over');
  ok('and the race ends at the next target', over?.results.find(x => x.name === 'A').path.length === 4);

  say('── Two sessions with one daily id ──');
  c = await atMiddle(20, lookupHold(ALIAS));
  let other = await startDaily(id(20));
  pending = click(c, ALIAS);
  await sleep(200);
  await other.act({ type: 'give_up_vote' });
  await release();
  await pending;
  rows = await board();
  ok(`a click still being checked beats a later surrender elsewhere (${show(rows)})`, win(rows));

  await fresh();
  holdIf(linkHold(ORIGIN));
  c = await startDaily(id(21));
  other = await startDaily(id(21));
  pending = click(c, 'Middle'); // slow, so the surrender waits its turn
  await sleep(100);
  surrender = c.act({ type: 'give_up_vote' });
  await sleep(100);
  const later = click(other, GOAL); // wins, but after that surrender arrived
  await Promise.all([pending, surrender, later]);
  await release();
  rows = await board();
  ok(`a surrender counts from when it arrived (${show(rows)})`, rows.length === 1 && rows[0].won === false);

  say('── Undo before the click is decided ──');
  // Undo while the click is checked, then another click from the same page.
  async function quickUndo(who, label, from, undone, next) {
    s.linkCache.clear();
    holdIf(linkHold(from));
    const first = click(who, undone);
    await sleep(100);
    const undo = who.act({ type: 'navigate_undo', article: u(undone) });
    await sleep(100);
    await release();
    await Promise.all([first, undo]);
    const second = await click(who, next);
    await sleep(100);
    const at = who.events.filter(e => e.type === 'player_progress').at(-1);
    ok(`${label} (${second.error || 'accepted'}, ${at?.steps} pages, ${at?.currentArticle})`,
      second.ok && at?.steps === 2 && at.currentArticle === u(next));
  }
  await fresh();
  links.set(ORIGIN, ['Middle', 'Far', GOAL]);
  [a, b] = await room('classic', classic);
  await quickUndo(a, 'classic', ORIGIN, 'Middle', 'Far');
  await click(b, 'Not linked'); // refused
  await b.act({ type: 'navigate_undo', article: 'Not_linked' });
  const kept = await click(b, 'Middle');
  ok('the undo of a refused click does nothing', kept.ok);
  await fresh();
  links.set('Start page', ['Aye', 'Eff']);
  [a, b] = await room('tri', tri);
  await quickUndo(a, 'tri', 'Start page', 'Aye', 'Eff');
  await fresh();
  const solo = await connect();
  await solo.act({ type: 'start_single', name: 'M', mode: 'marathon' });
  const start0 = await solo.waitFor('game_start', 8000);
  await sleep(200);
  const from = spaced(start0.origin || start0.pair?.origin);
  links.set(from, ['Aye', 'Eff']);
  await quickUndo(solo, 'marathon', from, 'Aye', 'Eff');

  const { pass, fail } = results();
  say(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { say('❌ crashed:', e.stack || e); process.exit(2); });
