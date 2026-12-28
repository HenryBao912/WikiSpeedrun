#!/usr/bin/env node
// Marathon targets and Wikipedia's limit per minute — run: node scripts/testMarathonStock.js
// No network: wikiTestKit.js answers for Wikipedia. A "minute" lasts 2 s here
// and the click deadline 0.6 s. ~40s.
//
// Guards the Dec 28 2026 fix. Wikipedia allows us 200 requests a minute. Every
// marathon round prepared its own targets at ~35 requests each, sent the
// 200 within half a minute of its start, and then everybody's clicks were
// refused with it (Dec 24-28 prod: all eleven windows with 429s had a marathon).
//
//   1. The limit: background work stops at its share of a minute, player
//      requests don't; one that is waiting starts at once when a player needs
//      it; two player requests in a row don't wait for each other's timer;
//      bulk takes a smaller share, and a trickle in a busy minute. When
//      players alone fill the share, background goes on at a trickle.
//   2. The stock: a round starts from prepared targets without a request;
//      the least shown go first; worn and old ones are replaced and the stock
//      never shrinks; an empty stock, a refusing Wikipedia and a player who
//      runs out are all survived.
//   3. The clicks: no lookup for an article that can't be the target; none
//      holds the click, and its hit counts once, with the clicks it took,
//      unless the target, the step, the round or the player is gone.
//   4. The pick: one fetch of the article's links whatever happens, and an
//      answer in time; repeats when only targets one link away are left; a
//      round restarted meanwhile isn't touched. After a dropped connection the
//      client gets the clock, the score and the target again.

const LIMITS = `
function setLimits(low, bulk, trickle, lowTrickle = 0, ceiling = 1e6) {
  WIKI_LOW_PER_MIN = low; WIKI_BULK_PER_MIN = bulk; WIKI_BULK_TRICKLE_PER_MIN = trickle;
  wikiStarts.length = wikiBulkStarts.length = 0;
  if (typeof wikiLowStarts !== 'undefined') { WIKI_LOW_TRICKLE_PER_MIN = lowTrickle; WIKI_TRICKLE_CEILING = ceiling; wikiLowStarts.length = 0; }
}
function histories() { return [wikiStarts.length, typeof wikiLowStarts === 'undefined' ? 0 : wikiLowStarts.length, wikiBulkStarts.length]; }
function stockOn(v) { marathonStockOn = v; }
`;
global.WIKI_KIT = {
  internals: ['setLimits', 'histories', 'stockOn', 'rooms', 'getPageLinks', 'withWikiPriority', 'inWikiBulk', 'cacheDestination',
    'marathonStock', 'fillMarathonStock', 'stockMarathonTarget', 'noteMarathonShown', 'normalizeArticle', 'MARATHON_WARM_AHEAD', 'MARATHON_STOCK_ROOMS', 'endMarathonForRoom'],
  replace: [
    ['const WIKI_LOW_PER_MIN =', 'let WIKI_LOW_PER_MIN ='],
    ['const WIKI_LOW_TRICKLE_PER_MIN =', 'let WIKI_LOW_TRICKLE_PER_MIN ='],
    ['const WIKI_TRICKLE_CEILING =', 'let WIKI_TRICKLE_CEILING ='],
    ['const WIKI_BULK_PER_MIN =', 'let WIKI_BULK_PER_MIN ='],
    ['const WIKI_BULK_TRICKLE_PER_MIN =', 'let WIKI_BULK_TRICKLE_PER_MIN ='],
    ['const WIKI_MINUTE_MS = 60 * 1000;', 'const WIKI_MINUTE_MS = 2000;'],
    ['const WIKI_MIN_INTERVAL_MS = 100;', 'const WIKI_MIN_INTERVAL_MS = 10;'],
    ['const CLICK_DEADLINE_MS = 3000;', 'const CLICK_DEADLINE_MS = 600;'],
    ['const MARATHON_STOCK_SIZE = 40;', 'const MARATHON_STOCK_SIZE = 10;'],
    ['let marathonStockRetryMs = 60 * 1000;', 'let marathonStockRetryMs = 100;'],
    ['setTimeout(r, 1000)); // supply tick', 'setTimeout(r, 50));'],
    ['5000 * Math.min(++fails, 3)', '200 * Math.min(++fails, 3)'],
    ['let wikiPumpTimer = null;', LIMITS + 'let wikiPumpTimer = null;'],
  ],
};
const kit = require('./wikiTestKit.js');
const { s, say, sleep, ok, results, start, fresh, release, holdIf, refuseIf, requests, connect, click, links, more, redirects, spaced } = kit;

const NONE = 1e6;
const MINUTE = 2000;
const hi = fn => s.withWikiPriority(fn);
const titleOf = r => spaced(r.p.titles || r.p.bltitle);
const asked = re => requests.filter(r => re.test(titleOf(r)));
const builds = () => requests.filter(r => r.p.prop === 'redirects').length; // one per target prepared
async function until(cond, ms = 6000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(10)) if (cond()) return true;
  return false;
}
const busiest = reqs => Math.max(0, ...reqs.map(a => reqs.filter(b => b.t >= a.t && b.t < a.t + MINUTE - 20).length));

async function limit() {
  say('── 1. The limit per minute ──');
  s.setLimits(30, 15, 4);
  requests.length = 0;
  const lows = Array.from({ length: 45 }, (_, i) => s.getPageLinks(`Low ${i}`));
  await until(() => asked(/^Low /).length === 30);
  await sleep(300);
  ok(`background stops at its share (${asked(/^Low /).length} of 45 started, share 30)`, asked(/^Low /).length === 30);

  let t = Date.now();
  await hi(() => s.getPageLinks('Click'));
  ok(`a player request goes at once (${Date.now() - t} ms)`, Date.now() - t < 200);

  await sleep(100); // nothing in flight that would wake the queue by itself
  t = Date.now();
  await hi(() => s.getPageLinks('Low 40')); // queued above, waiting for the next minute
  ok(`a waiting request starts at once when a player needs it (${Date.now() - t} ms)`, Date.now() - t < 200);

  // The first answer never comes, so only the queue's own timer can start the second.
  holdIf(p => /^Held/.test(spaced(p.titles)));
  t = Date.now();
  const held = [hi(() => s.getPageLinks('Held one')), hi(() => s.getPageLinks('Held two'))];
  const both = await until(() => asked(/^Held/).length === 2, 500);
  ok(`two player requests in a row both start (${Date.now() - t} ms)`, both);
  await release();
  await Promise.all(held);

  await Promise.all(lows);
  const low = asked(/^Low /).filter(r => titleOf(r) !== 'Low 40');
  ok(`the rest followed in the next minute; never more than 30 in one (${busiest(low)})`, low.length === 44 && busiest(low) <= 30);

  await sleep(MINUTE);
  requests.length = 0;
  const bulk = Array.from({ length: 20 }, (_, i) => s.inWikiBulk(() => s.getPageLinks(`Bulk ${i}`)));
  await sleep(600);
  ok(`bulk alone stops at its smaller share (${asked(/^Bulk /).length} of 20 started, share 15)`, asked(/^Bulk /).length === 15);
  await Promise.all(bulk);

  await sleep(MINUTE);
  requests.length = 0;
  const mixed = [
    ...Array.from({ length: 10 }, (_, i) => s.inWikiBulk(() => s.getPageLinks(`Bulk b${i}`))),
    ...Array.from({ length: 20 }, (_, i) => s.getPageLinks(`Low b${i}`)),
  ];
  await sleep(600);
  const [nl, nb] = [asked(/^Low b/).length, asked(/^Bulk b/).length];
  ok(`in a busy minute background goes on and bulk trickles (${nl} of 20, ${nb} of 10)`, nl === 20 && nb >= 4 && nb < 10);
  await Promise.all(mixed);

  // Players alone send 40 a minute, over background's share of 30.
  await sleep(MINUTE);
  s.setLimits(30, 15, 4, 6);
  let busy = true, n = 0;
  const players = (async () => { while (busy) { hi(() => s.getPageLinks(`Hi d${n++}`)); await sleep(50); } })();
  await sleep(MINUTE);
  requests.length = 0;
  const waitingD = [
    ...Array.from({ length: 5 }, (_, i) => s.inWikiBulk(() => s.getPageLinks(`Bulk d${i}`))),
    ...Array.from({ length: 15 }, (_, i) => s.getPageLinks(`Low d${i}`)),
  ];
  await sleep(MINUTE * 1.5);
  busy = false; await players;
  const [ld, bd] = [asked(/^Low d/), asked(/^Bulk d/)];
  ok(`players alone fill the share: background and bulk still trickle (${ld.length} and ${bd.length} in 1.5 minutes, at most ${busiest([...ld, ...bd])} in one)`,
    ld.length >= 6 && bd.length >= 1 && busiest([...ld, ...bd]) <= 6);
  s.setLimits(NONE, NONE, NONE, NONE);
  await Promise.all(waitingD);

  // Players send 36, near the limit of 40: the trickle takes only what is left
  // under its ceiling of 38.
  await sleep(MINUTE);
  s.setLimits(30, 15, 4, 6, 38);
  requests.length = 0;
  await Promise.all(Array.from({ length: 36 }, (_, i) => hi(() => s.getPageLinks(`Hi e${i}`))));
  const waitingE = Array.from({ length: 6 }, (_, i) => s.getPageLinks(`Low e${i}`));
  await sleep(500);
  ok(`…but not over the limit (${asked(/^Low e/).length} of 6 started next to 36 player requests)`, asked(/^Low e/).length === 2);
  s.setLimits(NONE, NONE, NONE, NONE);
  await Promise.all(waitingE);

  // Quiet times: the lists of starts don't grow.
  await sleep(MINUTE + 50);
  await s.inWikiBulk(() => s.getPageLinks('Quiet'));
  ok(`starts older than a minute are forgotten (${s.histories().join(', ')})`, s.histories().every(n => n <= 1));

  // A build that waits as bulk, and then a game needs that very article.
  await sleep(MINUTE);
  s.setLimits(100, 15, 4);
  await Promise.all(Array.from({ length: 20 }, (_, i) => s.getPageLinks(`Low c${i}`)));
  const slow = s.inWikiBulk(() => s.cacheDestination('Shared goal'));
  await sleep(200);
  const waiting = asked(/^Shared goal/).length;
  t = Date.now();
  await s.cacheDestination('Shared goal');
  ok(`a build held as bulk finishes when a game needs it (${waiting} requests before, then ${Date.now() - t} ms)`, waiting < 10 && Date.now() - t < 1000);
  await slow;
}

const marathonRoom = async (duration = '5m') => {
  const c = await connect();
  const from = builds();
  const t = Date.now();
  await c.act({ type: 'start_single', name: 'M', mode: 'marathon', duration });
  const began = await c.waitFor('game_start', 8000);
  const ms = Date.now() - t;
  const code = c.events.find(e => e.type === 'connected').playerId;
  const room = [...s.rooms.values()].find(r => r.players.has(code));
  return { c, room, m: room.marathon, rp: room.players.get(code), began, ms, built: () => builds() - from };
};
const ready = m => [...m.candidates.values()].filter(e => e.data).length;
async function nextTarget(g) {
  const n = g.c.events.filter(e => e.type === 'marathon_next_target' && e.target).length;
  await g.c.act({ type: 'mk_request_next' });
  await until(() => g.c.events.filter(e => e.type === 'marathon_next_target' && e.target).length > n);
  return g.rp.marathonState.currentTarget;
}

async function stock() {
  say('── 2. The stock ──');
  s.setLimits(NONE, NONE, NONE);
  await fresh();
  const stocked = s.marathonStock('en').targets;

  const one = await marathonRoom();
  ok(`empty stock: the round starts with a target ready (${one.ms} ms, ${ready(one.m)} ready)`, !!one.began && !one.began.clockPending && ready(one.m) >= 1);
  await until(() => ready(one.m) === s.MARATHON_WARM_AHEAD);
  await sleep(300);
  ok(`…and gets ${s.MARATHON_WARM_AHEAD} in all, no more (${one.built()} prepared)`, one.built() === s.MARATHON_WARM_AHEAD);
  ok(`…which stay in stock (${stocked.size})`, stocked.size === s.MARATHON_WARM_AHEAD);

  const two = await marathonRoom();
  await sleep(300);
  ok(`the next round takes them: ${two.built()} prepared, ${ready(two.m)} ready (${two.ms} ms)`, two.built() <= 1 && ready(two.m) === s.MARATHON_WARM_AHEAD && !two.began.clockPending);
  const shown = await nextTarget(two);
  const mark = [...stocked.values()].find(t => t.title === shown.title);
  ok(`a target that was shown is marked (${mark.rooms})`, mark.rooms === 1);
  await two.c.act({ type: 'mk_skip' });
  one.c.close(); two.c.close();

  s.stockOn(true);
  let low = Infinity;
  const watch = setInterval(() => { low = Math.min(low, stocked.size); }, 5);
  s.fillMarathonStock('en');
  await until(() => stocked.size === 10);
  await until(() => !s.marathonStock('en').filling);
  ok(`the stock fills up and stops (${stocked.size} of 10)`, stocked.size === 10);
  low = Infinity;
  const [w, old] = [...stocked.keys()];
  const [wasW, wasOld] = [stocked.get(w), stocked.get(old)]; // the same title can be drawn again
  const gone = () => stocked.get(w) !== wasW && stocked.get(old) !== wasOld;
  stocked.get(old).at -= 25 * 60 * 60 * 1000;
  stocked.get(w).rooms = s.MARATHON_STOCK_ROOMS - 1;
  s.noteMarathonShown({ shown: new Set() }, stocked.get(w).title, 'en');
  await until(() => gone() && !s.marathonStock('en').filling);
  ok(`a worn target and a day-old one are replaced, never fewer than 10 (${low})`, gone() && low === 10 && stocked.size === 10);
  clearInterval(watch);
  s.stockOn(false);

  // Three rounds in a row, three targets each: nothing shown twice.
  for (const t of stocked.values()) t.rooms = 0;
  const before = builds();
  const seen = [];
  for (let i = 0; i < 3; i++) {
    const g = await marathonRoom();
    for (let k = 0; k < 3; k++) {
      seen.push((await nextTarget(g)).title);
      g.rp.marathonState.currentTarget = null;
    }
    g.c.close();
  }
  ok(`three rounds in a row, ${new Set(seen).size} different targets of ${seen.length}`, new Set(seen).size >= 8);
  ok(`…without preparing any (${builds() - before})`, builds() === before);

  // Wikipedia refuses everything, with nothing in stock.
  await fresh(); stocked.clear();
  refuseIf(() => true);
  const bad = await marathonRoom();
  ok(`Wikipedia refuses everything: the round still starts (${bad.ms} ms), its clock waits`, !!bad.began && bad.began.clockPending === true && bad.ms < 5000);
  refuseIf(() => false);
  await until(() => ready(bad.m) >= 1, 12000);
  const got = await nextTarget(bad);
  ok('…and goes on when Wikipedia answers again', !!got && !!bad.c.events.find(e => e.type === 'marathon_clock_start'));
  bad.c.close();

  // Bulk is shut (a busy minute) and the player runs out.
  await fresh(); stocked.clear();
  const g = await marathonRoom();
  await until(() => ready(g.m) >= 3);
  s.setLimits(NONE, 0, 0);
  await sleep(300);
  const had = ready(g.m);
  for (const k of g.m.candidates.keys()) g.rp.marathonState.usedTitles.add(k);
  ok(`a player who runs out in a busy minute gets a new target (had ${had})`, await until(() => ready(g.m) > had, 3000));
  s.setLimits(NONE, NONE, NONE);
  g.c.close();
}

async function clicks() {
  say('── 3. The clicks ──');
  await fresh();
  const g = await marathonRoom();
  const hits = () => g.c.events.filter(e => e.type === 'marathon_target_hit');
  const lookups = t => requests.filter(r => titleOf(r) === t && r.p.redirects && !r.p.prop && !r.p.list).length;
  // A redirect to the target, known as one and linked from everywhere.
  const target = async alias => {
    const t = await nextTarget(g);
    redirects.set(alias, spaced(t.title));
    g.m.candidates.get(s.normalizeArticle(t.title)).data.aliases.add(s.normalizeArticle(alias));
    return t;
  };

  await target('Alias one');
  await click(g.c, 'Elsewhere');
  ok('an article that is no redirect to the target costs no lookup', lookups('Elsewhere') === 0 && hits().length === 0);
  await click(g.c, 'Alias one');
  await until(() => hits().length === 1);
  ok(`a redirect to the target is a hit, ${hits()[0]?.clicks} clicks`, hits().length === 1 && hits()[0].clicks === 2);

  await target('Alias two');
  holdIf(p => /^Alias/.test(spaced(p.titles)) && !p.prop);
  const slow = await click(g.c, 'Alias two');
  ok(`a slow lookup doesn't hold the click (${slow.ms} ms)`, slow.ok && slow.ms < 300);
  await click(g.c, 'Elsewhere two');
  await release();
  await until(() => hits().length === 2);
  ok(`…and its hit still counts, with the 1 click it took (${hits()[1]?.clicks})`, hits().length === 2 && hits()[1].clicks === 1);

  await target('Alias three');
  holdIf(p => /^Alias/.test(spaced(p.titles)) && !p.prop);
  await click(g.c, 'Alias three');
  await g.c.act({ type: 'mk_skip' });
  await release();
  ok('a target skipped meanwhile is no hit', hits().length === 2);

  g.rp.marathonState.currentTarget = null;
  await target('Alias four');
  holdIf(p => /^Alias/.test(spaced(p.titles)) && !p.prop);
  const pair = await Promise.all([click(g.c, 'Alias four'), click(g.c, 'Alias four')]);
  await release();
  ok(`…nor the click right behind it (${pair[1].ms} ms)`, pair.every(r => r.ok && r.ms < 300));
  ok(`two clicks on it make one hit (${hits().length - 2})`, hits().length === 3);

  await target('Alias undone');
  holdIf(p => /^Alias/.test(spaced(p.titles)) && !p.prop);
  await click(g.c, 'Alias undone');
  await g.c.act({ type: 'navigate_undo', article: 'Alias_undone' });
  await click(g.c, 'Elsewhere three');
  await release();
  ok('a click undone meanwhile is no hit', hits().length === 3 && !!g.rp.marathonState.currentTarget);

  g.rp.marathonState.currentTarget = null;
  await target('Alias five');
  holdIf(p => /^Alias/.test(spaced(p.titles)) && !p.prop);
  await click(g.c, 'Alias five');
  g.room.started = false;
  await release();
  ok('a round that ended meanwhile gets no hit', hits().length === 3);

  g.room.started = true;
  g.rp.marathonState.currentTarget = null;
  await target('Alias six');
  holdIf(p => /^Alias/.test(spaced(p.titles)) && !p.prop);
  await click(g.c, 'Alias six');
  await g.c.act({ type: 'start_single', name: 'M', mode: 'marathon', duration: '5m' });
  await release();
  ok("a hit from a room the player left doesn't reach their new round", hits().length === 3);
  g.c.close();

  // The clock runs out while a click on the target is checked (multiplayer).
  const a = await connect(), b = await connect();
  const { code } = await a.act({ type: 'create_room', name: 'A' });
  await b.act({ type: 'join_room', name: 'B', code });
  await a.act({ type: 'set_mode', mode: 'marathon' });
  await a.act({ type: 'start_game' });
  await a.waitFor('game_start', 8000);
  const room = s.rooms.get(code);
  await a.act({ type: 'mk_request_next' });
  const goal = (await a.waitFor('marathon_next_target')).target.title;
  links.set(spaced(room.marathon.startArticle), [spaced(goal)]);
  s.linkCache.clear();
  holdIf(p => p.prop === 'links');
  const last = click(a, goal);
  await sleep(100);
  await s.endMarathonForRoom(room, code);
  await last;
  await release();
  ok('a click still being checked when the clock runs out is no hit',
    !!a.events.find(e => e.type === 'game_over') && !a.events.find(e => e.type === 'marathon_target_hit'));

  // Two clicks wait for their checks; meanwhile the player skips and gets the
  // very article of the second click as the next target.
  await a.act({ type: 'play_again' });
  await a.act({ type: 'start_game' });
  await until(() => room.started && room.marathon && ready(room.marathon) >= 3);
  const rp = [...room.players.values()][0];
  await a.act({ type: 'mk_request_next' });
  const from = spaced(room.marathon.startArticle);
  room.marathon.toBuild.length = 0; // no new target may come between
  room.marathon.targetCap = room.marathon.candidates.size;
  await sleep(300);
  const cands = [...room.marathon.candidates.values()].filter(e => e.data && e.title !== rp.marathonState.currentTarget.title);
  const soon = cands[0].title;
  rp.marathonState.usedTitles = new Set([...room.marathon.candidates.keys()].filter(k => k !== s.normalizeArticle(soon)));
  links.set(from, ['Between']); links.set('Between', [spaced(soon)]);
  s.linkCache.clear();
  await s.getPageLinks(room.marathon.startArticle);
  holdIf(p => p.prop !== 'links' || spaced(p.titles) === 'Between');
  const clicks2 = [click(a, 'Between'), click(a, soon)];
  await sleep(50);
  await a.act({ type: 'mk_skip' });
  const nowIs = rp.marathonState.currentTarget?.title;
  await release(); await Promise.all(clicks2);
  const early = rp.marathonState.events.filter(e => e.kind === 'hit').length;
  ok(`a click can't hit a target that came after it (${nowIs}, expected ${soon}; ${early} hits)`, nowIs === soon && !early);

  // The player leaves for a new game while a click is checked.
  s.linkCache.clear();
  holdIf(p => p.prop === 'links');
  const old = click(a, 'Between');
  await sleep(50);
  await a.act({ type: 'start_single', name: 'A', mode: 'marathon', duration: '5m' });
  const nEv = a.events.length;
  const reply = await old;
  await release();
  ok('…and its reply takes nothing back there', reply.ok === true);
  ok("a click from the old room doesn't show in the new one", !a.events.slice(nEv).some(e => e.type === 'player_progress' && e.currentArticle === 'Between'));
  a.close(); b.close();
}

async function picks() {
  say('── 4. The pick, a restart, a dropped connection ──');
  await fresh();
  let g = await marathonRoom();
  await until(() => ready(g.m) === s.MARATHON_WARM_AHEAD);
  const here = spaced(g.m.startArticle);
  s.linkCache.clear();
  refuseIf(p => p.prop === 'links' && spaced(p.titles) === here);
  requests.length = 0;
  let t = Date.now();
  const got = await nextTarget(g);
  const took = Date.now() - t;
  await sleep(2500); // the tries go on after the answer
  const tries = requests.filter(r => r.p.prop === 'links' && titleOf(r) === here).length;
  ok(`Wikipedia refuses the article's links: a target after ${took} ms, ${tries} requests for ${ready(g.m)} targets`, !!got && took < 1000 && tries <= 3);
  ok(`…that pays as the closest, since it may be one click away (${got?.hops} hops)`, got?.hops === 2);
  refuseIf(() => false);

  // The links are there, but the live verification hangs.
  g.rp.marathonState.currentTarget = null;
  links.set(here, Array.from({ length: 22 }, (_, i) => `Mid ${i}`));
  s.linkCache.clear();
  holdIf(p => p.prop === 'links' && /^Mid /.test(spaced(p.titles)));
  t = Date.now();
  await g.c.act({ type: 'mk_request_next' });
  ok(`a hanging live verification: a target after ${Date.now() - t} ms`, !!g.rp.marathonState.currentTarget && Date.now() - t < 1000);
  await release();
  links.delete(here);

  // Two requests at once (a poll and a skip): one target.
  g.rp.marathonState.currentTarget = null;
  g.rp.marathonState.usedTitles.clear();
  s.linkCache.clear();
  holdIf(p => p.prop === 'links');
  const told0 = () => g.c.events.filter(e => e.type === 'marathon_next_target' && e.target).length;
  const n0 = told0();
  const both = [g.c.act({ type: 'mk_request_next' }), g.c.act({ type: 'mk_request_next' })];
  await sleep(100); await release(); await Promise.all(both);
  ok(`two requests at once give one target, once (${told0() - n0})`, told0() - n0 === 1 && g.rp.marathonState.usedTitles.size === 1);

  // The player clicks on while the pick waits for the links of where they were.
  const near = [...g.m.candidates.values()].at(-1).title;
  g.rp.marathonState.currentTarget = null;
  g.rp.marathonState.usedTitles = new Set([...g.m.candidates.keys()].filter(k => k !== s.normalizeArticle(near) && k !== [...g.m.candidates.keys()][0]));
  links.set('Next stop', [spaced(near)]);
  links.set(here, [`${spaced(near)} back 1`]); // two links from here, one from Next stop
  s.linkCache.clear();
  holdIf(p => p.prop === 'links' && spaced(p.titles) === here);
  const picking = g.c.act({ type: 'mk_request_next' });
  await sleep(100);
  await click(g.c, 'Next stop');
  await release(); await picking;
  ok(`a click during the pick: the target isn't one link from where the player is now (${g.rp.marathonState.currentTarget?.title})`,
    !!g.rp.marathonState.currentTarget && g.rp.marathonState.currentTarget.title !== near);
  await g.c.act({ type: 'navigate_undo', article: 'Next_stop' });

  // They click on twice, during the second pick too: no target yet, and one limit for both.
  g.rp.marathonState.currentTarget = null;
  g.rp.marathonState.usedTitles = new Set([...g.m.candidates.keys()].filter(k => k !== s.normalizeArticle(near)));
  links.set('Second stop', ['Filler']);
  s.linkCache.clear();
  holdIf(p => p.prop === 'links' && [here, 'Second stop', 'Next stop'].includes(spaced(p.titles)));
  t = Date.now();
  const twice = g.c.act({ type: 'mk_request_next' });
  await sleep(100);
  await click(g.c, 'Second stop');
  await kit.releaseOnly(p => spaced(p.titles) === here); // the second pick starts, and waits
  await click(g.c, 'Next stop');
  await twice;
  const waited = Date.now() - t;
  ok(`two clicks during the pick: no target, after ${waited} ms (limit 600)`, !g.rp.marathonState.currentTarget && waited < 900);
  await release();
  await g.c.act({ type: 'navigate_undo', article: 'Next_stop' });
  await g.c.act({ type: 'navigate_undo', article: 'Second_stop' });

  // The second page of the article's links fails: the target may be on it.
  g.rp.marathonState.currentTarget = null;
  links.set(here, Array.from({ length: 30 }, (_, i) => `First page ${i}`));
  more.set(here, null);
  s.linkCache.clear();
  await g.c.act({ type: 'mk_request_next' });
  ok(`half of the article's links: the target pays as the closest (${g.rp.marathonState.currentTarget?.hops} hops)`, g.rp.marathonState.currentTarget?.hops === 2);
  more.clear(); links.delete(here);

  // Every target used but one, which the article links to, and no more to come.
  g.m.toBuild.length = 0;
  g.m.targetCap = g.m.candidates.size;
  await sleep(300);
  const keys = [...g.m.candidates.keys()];
  g.rp.marathonState.usedTitles = new Set(keys.slice(1));
  g.rp.marathonState.currentTarget = null;
  links.set(here, [spaced(g.m.candidates.get(keys[0]).title)]);
  s.linkCache.clear();
  await g.c.act({ type: 'mk_request_next' });
  const again = g.rp.marathonState.currentTarget;
  ok(`only a target one link away is left: an earlier one comes again (${again?.title})`, !!again && s.normalizeArticle(again.title) !== keys[0]);
  // …even if it is the one just skipped.
  links.set(here, keys.filter(k => k !== s.normalizeArticle(again.title)).map(k => spaced(g.m.candidates.get(k).title)));
  s.linkCache.clear();
  await g.c.act({ type: 'mk_skip' });
  ok('all others one link away: the skipped one comes again', g.rp.marathonState.currentTarget?.title === again.title);
  // …but not while more are in preparation: then the player waits for a new one.
  g.m.dry = false;
  s.linkCache.clear();
  await g.c.act({ type: 'mk_skip' });
  ok('…but not while more are in preparation', g.rp.marathonState.currentTarget === null);
  g.m.dry = true;
  links.delete(here); s.linkCache.clear();
  await g.c.act({ type: 'mk_request_next' });

  // The connection drops while a hit is being looked up.
  await g.c.act({ type: 'mk_skip' });
  const goal = g.rp.marathonState.currentTarget;
  redirects.set('Alias drop', spaced(goal.title));
  g.m.candidates.get(s.normalizeArticle(goal.title)).data.aliases.add('alias drop');
  holdIf(p => /^Alias/.test(spaced(p.titles)) && !p.prop);
  await click(g.c, 'Alias drop');
  const me = g.c.events.find(e => e.type === 'connected');
  const back = `?playerId=${me.playerId}&rt=${me.reconnectToken}`;
  g.c.close();
  const released = release();
  await sleep(100);
  const c2 = await connect(back);
  await released;
  const told = c2.events.find(e => e.type === 'marathon_next_target');
  ok(`after a dropped connection the client learns of the hit (${told?.liveScore?.completed} counted) and that it has no target`,
    told?.target === null && told.liveScore.completed >= 1 && told.liveScore.total === s.computeMarathonScore(g.rp.marathonState.events).total && !!c2.events.find(e => e.type === 'marathon_clock_start'));
  await c2.act({ type: 'mk_request_next' });
  const title = g.rp.marathonState.currentTarget?.title;
  const c3 = await connect(back);
  await sleep(100);
  ok('…and with a target it gets that one again', !!title && c3.events.find(e => e.type === 'marathon_next_target')?.target?.title === title);

  // A skip still picking when the round is restarted.
  s.linkCache.clear();
  holdIf(p => p.prop === 'links');
  const skip = c3.act({ type: 'mk_skip' });
  await sleep(100);
  await c3.act({ type: 'play_again' });
  const nOld = c3.events.filter(e => e.type === 'marathon_next_target').length;
  await release(); await skip;
  const m2 = g.room.players.get(me.playerId).marathonState;
  ok('an old skip leaves the new round and its player alone', g.room.marathon !== g.m && m2.currentTarget === null && m2.usedTitles.size === 0
    && !g.room.marathon.pickMisses && c3.events.filter(e => e.type === 'marathon_next_target').length === nOld);
  c3.close(); c2.close();

  // Restarted while the first round still waits for its first target.
  await fresh(); s.marathonStock('en').targets.clear();
  holdIf(() => true);
  const c = await connect();
  const { code } = await c.act({ type: 'start_single', name: 'M', mode: 'marathon', duration: '5m' });
  await sleep(200);
  await c.act({ type: 'play_again' });
  await sleep(200);
  await release();
  await until(() => c.events.find(e => e.type === 'game_start'));
  await sleep(300);
  const starts = c.events.filter(e => e.type === 'game_start');
  ok(`restarted before it began: one start, for the round that runs (${starts.length})`,
    starts.length === 1 && starts[0].origin === s.rooms.get(code).marathon.startArticle);
  c.close();
}

(async () => {
  await start();
  if (s.setLimits) {
    await limit();
    await stock();
  } else say('  (no limit per minute in this server: the clicks only)');
  await clicks();
  await picks();
  const { pass, fail } = results();
  say(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { say('❌ crashed:', e.stack || e); process.exit(2); });
