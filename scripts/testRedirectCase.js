#!/usr/bin/env node
// Titles that differ only in case are different pages on Wikipedia: "PIZZA"
// redirects to "Pizza (disambiguation)", "Pizza" is the dish. No network, ~5s.
//
// Every wiki cache used one lower-case key for both, so after one player
// clicked PIZZA the server took everyone on "Pizza" to be on the
// disambiguation page, and refused the links they saw for up to 24 hours.
//
// Usage: node scripts/testRedirectCase.js [--server path/to/other/server.js]

const kit = require('./wikiTestKit');
const { s, say, ok, start, fresh, startDaily, click, links, redirects, logs, id, ORIGIN, GOAL } = kit;

const DISH = 'Pizza', CAPS = 'PIZZA', DISAMBIG = 'Pizza (disambiguation)';
const refused = () => logs.filter(l => l.event === 'navigate_rejected').length;

async function main() {
  await start();
  links.set(ORIGIN, [DISH, CAPS]);
  links.set(DISH, ['Tomato', GOAL]);
  links.set(DISAMBIG, ['Pizza Hut']);
  redirects.set(CAPS, DISAMBIG);

  say('1. PIZZA first, then Pizza');
  await fresh();
  const a = await startDaily(id(1));
  ok('a click on PIZZA counts', (await click(a, CAPS)).ok);
  const b = await startDaily(id(2));
  ok('a click on Pizza counts', (await click(b, DISH)).ok);
  ok('a link on Pizza is accepted', (await click(b, 'Tomato')).ok);
  ok('nothing was refused', refused() === 0);
  ok('PIZZA leads to the disambiguation page', (await click(a, 'Pizza Hut')).ok);

  say('2. Pizza first, then PIZZA');
  await fresh();
  const c = await startDaily(id(3));
  await click(c, DISH);
  const d = await startDaily(id(4));
  await click(d, CAPS);
  ok('a link that only Pizza has is refused on the disambiguation page', (await click(d, 'Tomato')).ok === false);
  ok('a link on the disambiguation page is accepted', (await click(d, 'Pizza Hut')).ok);
  ok('Pizza still wins with its link to the goal', (await click(c, GOAL)).ok && !!await c.waitFor('game_over'));

  say('3. Lookups at the same time do not share an answer');
  await fresh();
  const [r1, r2, r3] = await Promise.all([CAPS, DISH, 'pizza'].map(t => s.resolveRedirect(t)));
  ok('PIZZA → Pizza (disambiguation)', r1 === 'Pizza_(disambiguation)');
  ok('Pizza → Pizza', r2 === 'Pizza');
  ok('pizza → same entry as Pizza (Wikipedia capitalises the first letter)', r3 === 'Pizza' && s.redirectCache.size === 2);
  const [l1, l2] = await Promise.all([CAPS, DISH].map(t => s.getPageLinks(t)));
  ok('the two link sets differ', l1.has('pizza hut') && !l1.has('tomato') && l2.has('tomato') && !l2.has('pizza hut'));

  say('4. Distances');
  await fresh();
  const dest = { hop1: new Set(), hop2: new Set(), aliases: new Set([s.normalizeArticle(GOAL)]) };
  const far = await s.computeDistance(CAPS, GOAL, dest);
  const near = await s.computeDistance(DISH, GOAL, dest);
  ok(`PIZZA is far from the goal (${far}), Pizza links to it (${near})`, far > 3 && near === 1);

  // A page that lists both spellings: the path through Pizza is found in the
  // cache whichever comes first, and both are offered for fetching.
  const viaHub = { hop1: new Set(['tomato']), hop2: new Set(), aliases: new Set(['far goal']) };
  for (const both of [[CAPS, DISH], [DISH, CAPS]]) {
    await fresh();
    links.set('Both', both);
    await s.getPageLinks(DISH);
    await s.getPageLinks(CAPS);
    const got = await s.computeDistance('Both', 'Far goal', viaHub);
    ok(`links ${both.join(', ')}: 3 hops through Pizza (got ${got})`, got === 3);
    const drawn = s.sampleWikiTitles(await s.getPageLinks('Both'), 5).sort();
    ok(`both spellings are drawn (${drawn})`, String(drawn) === 'PIZZA,Pizza');
    const set = await s.getPageLinks('Both');
    const single = new Set(Array.from({ length: 200 }, () => s.sampleWikiTitles(set, 1)[0]));
    ok('a draw of one can give either spelling', single.size === 2);
  }
  // Two clicks repair one stale set: the probes confirm both spellings.
  for (const both of [[CAPS, DISH], [DISH, CAPS]]) {
    await fresh();
    links.set('Stale', ['Other']);
    const stale = await s.getPageLinks('Stale');
    links.set('Stale', ['Other', ...both]);
    const moves = await Promise.all(both.map(t => s.isLegalMove('Stale', t)));
    for (const t of both) s.rememberWikiTitle(stale, t); // again: nothing new
    const kept = s.sampleWikiTitles(stale, 9).sort();
    ok(`repairs with ${both.join(', ')} keep both (${kept})`, moves.every(Boolean) && String(kept) === 'Other,PIZZA,Pizza');
  }
  await fresh();
  links.set('One', [CAPS]);
  ok('a page that lists only PIZZA gives only PIZZA', String(s.sampleWikiTitles(await s.getPageLinks('One'), 5)) === CAPS);

  say('5. Titles Wikipedia keeps apart, JavaScript does not');
  // Wikipedia answers "missing" or "invalid" for these; the answer must not
  // land on the real page's entry.
  links.set('New York', ['Brooklyn']);
  for (const [label, odd] of [['U+FEFF', 'New\uFEFFYork'], ['a tab', 'New\tYork']]) {
    await fresh();
    redirects.set(odd, 'Nowhere');
    await s.resolveRedirect(odd);
    ok(`${label} inside New York: a link on the real page is accepted`, await s.isLegalMove('New_York', 'Brooklyn'));
    ok(`${label}: New York is still New York`, await s.resolveRedirect('New York') === 'New_York');
  }
  const key = t => s.cacheKey('en', t);
  ok('Georgian ა and Ა are two keys', key('\u10D0') !== key('\u1C90'));
  ok('i + U+0307 and I + U+0307 are two keys', key('i\u0307stanbul') !== key('I\u0307stanbul'));
  ok('é is one key, composed or not', key('Caf\u00E9') === key('Cafe\u0301'));
  ok('ß keeps its own key', key('ßx') !== key('SSx'));
  ok('underscores, spaces and a small first letter are one key', new Set(['new_York', 'New York', ' New__York '].map(key)).size === 1);

  say('6. Cache slots');
  await fresh();
  redirects.set('Old Dish', DISH);
  await s.getPageLinks('Old Dish');
  ok('an ordinary redirect takes one slot', s.linkCache.size === 1);
  redirects.set('NEW york', 'New York');
  await s.getPageLinks('NEW york');
  ok('a case-variant redirect answers for its page too', s.linkCache.get(key('New York'))?.value.has('brooklyn'));
  const full = new Map();
  for (let i = 0; i < 5000; i++) s.cacheSet(full, `k${i}`, i);
  s.cacheSet(full, 'k9', 'renewed');
  ok('renewing an entry in a full cache drops nothing', full.size === 5000 && full.has('k0'));
  for (let i = 0; i < 100; i++) s.cacheSet(full, `new${i}`, i);
  ok('the limit holds, and the renewed entry is not the next to go', full.size === 5000 && full.get('k9')?.value === 'renewed' && !full.has('k0'));

  for (const x of [a, b, c, d]) x.close();
  const { pass, fail } = kit.results();
  say(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch(e => { say('FAILED', e.stack); process.exit(1); });
