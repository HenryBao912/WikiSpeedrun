#!/usr/bin/env node
// Daily clicks under a slow Wikipedia — run: node scripts/testDailyDeadline.js
// No network: server.js runs in this process, https.get answers for Wikipedia
// and can hold any request, and a stub `pg` records the writes. ~35s.
//
//   1. With a Wikipedia that never answers, a daily click still gets its reply
//      within one 3 s deadline, winning or not.
//   2. A win that needs the redirect lookup is recognised when the answer
//      comes, timed at the click's arrival.
//   3. A check that outlives the reply holds the leaderboard row back. Illegal:
//      the row never appears. Legal: it does, with the name sent meanwhile.
//   4. Still first attempt only, and a row is not held for ever.
//
// --server <path/to/server.js> runs against another copy (next to index.html).

const { s, say, sleep, ok, results, start, fresh, release, holdIf, linkHold, connect, startDaily, click, board,
  links, redirects, writes, logs, spaced, id, ORIGIN, GOAL, ALIAS, CHECK_WAIT_MS } = require('./wikiTestKit');

(async () => {
  await start();
  links.set(ORIGIN, ['Middle', GOAL]);
  links.set('Middle', ['Far', ALIAS, GOAL]);
  links.set('Not linked', [GOAL]);
  redirects.set(ALIAS, GOAL);

  say('── 1. A Wikipedia that never answers ──');
  await fresh();
  // The destination's aliases never arrive, so a click can't skip its lookup.
  holdIf(p => p.prop === 'redirects');
  let c = await startDaily(id(1));
  // The round is on; from here nothing at all gets answered.
  for (const m of [s.linkCache, s.backlinkCache, s.redirectCache, s.aliasCache]) m.clear();
  holdIf(() => true);
  const a = await click(c, 'Middle');
  ok(`a click is answered: ${a.ms} ms`, a.ok === true && a.ms < 3300);
  const b = await click(c, ALIAS);
  ok(`the click that needs the redirect lookup too: ${b.ms} ms`, b.ok === true && b.ms < 3300);
  const w = await click(c, GOAL);
  ok(`and the winning click: ${w.ms} ms`, w.ok === true && w.ms < 3300 && !!await c.waitFor('game_over', 500));
  ok('the row waits while its checks run', (await board()).length === 0 && writes.length === 0);
  c.close();

  say('── 2. A win found after the reply ──');
  await fresh();
  holdIf(p => !p.list && !p.prop && spaced(p.titles) === ALIAS || p.prop === 'redirects');
  c = await startDaily(id(2));
  await click(c, 'Middle');
  const t0 = Date.now();
  const late = await click(c, ALIAS);
  ok(`the reply does not wait for the lookup (${late.ms} ms)`, late.ok === true && late.ms < 3300 && !c.events.some(e => e.type === 'game_over'));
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
  holdIf(linkHold(ORIGIN));
  c = await startDaily(id(3));
  const bad = await click(c, 'Not linked'); // not a link on the start page
  ok(`an unchecked move goes through after the deadline (${bad.ms} ms)`, bad.ok === true && bad.ms < 3300);
  await click(c, GOAL);
  ok('the player gets the result screen at once', !!await c.waitFor('game_over', 500));
  ok('the board does not have the row yet', (await board()).length === 0);
  await release();
  ok('illegal: not on the board and not in the database', (await board()).length === 0 && writes.length === 0);
  ok('and it is logged', logs.some(l => l.event === 'daily_result_voided' && l.article === 'Not_linked'));
  c.close();

  await fresh();
  holdIf(linkHold(ORIGIN));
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
  holdIf(p => !p.list && !p.prop && spaced(p.titles) === ALIAS || p.prop === 'redirects');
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
    holdIf(linkHold(ORIGIN));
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
  holdIf(linkHold(ORIGIN));
  c = await startDaily(id(7));
  await click(c, GOAL);
  await sleep(CHECK_WAIT_MS + 300);
  ok('a check that never ends is given up on: the row is added', (await board()).length === 1 && logs.some(l => l.event === 'daily_check_wait_timeout'));
  c.close();

  const { pass, fail } = results();
  say(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { say('❌ crashed:', e.stack || e); process.exit(2); });
