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
  ok('a link on the disambiguation page is accepted', (await click(d, 'Pizza Hut')).ok);
  ok('a link that only Pizza has is still refused there', (await click(d, 'Tomato')).ok === false);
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

  for (const x of [a, b, c, d]) x.close();
  const { pass, fail } = kit.results();
  say(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch(e => { say('FAILED', e.stack); process.exit(1); });
