#!/usr/bin/env node
// Title-case and backlink-limit tests — run: node scripts/testTitleCase.js
// No network, deterministic, ~20s. https.get is stubbed for Wikipedia hosts
// with a fake that is CASE-SENSITIVE after the first letter, like the real
// API: `nazi_germany` is a redirect stub that links only to "Nazi Germany"
// (unless the request follows redirects), and list=backlinks for it returns
// nothing.
//
// Guards the Dec 2026 fix. Link sets hold lower-case normalizeArticle() keys,
// and two code paths fetched set members back as titles:
//   1. computeDistance's live verification (getPageLinks of uncached outlinks)
//   2. cacheDestination's hop2 sample (getBacklinks of hop1 members)
// Each got a different page, cached under the real page's key: 5% of prod
// destination builds had a broken hop1 (Albert_Einstein: 0 backlinks), and
// 98% of legal_move_cache_repair events came from titles with an inner
// capital. Plus the backlink cache ignored the fetch limit: a 200-limit set
// answered a 2000-limit hop1 (Spain: exactly 200 backlinks).
//
//   1. A link set keeps the real spelling of every title its key can't
//      rebuild (addWikiTitle), and sampleWikiTitles draws from the whole set.
//   2. computeDistance fetches real titles and finds the 3-hop path; repeated
//      checks from one article keep reaching new links; a redirect spelling
//      that differs only in case ("Cinema Of The United States") is followed.
//   3. cacheDestination's hop2 asks for real titles and skips the
//      destination's own redirects; a destination that was a hop1 member of
//      an earlier build still gets its full hop1.
//   4. backlinksCover: a truncated 200 set doesn't answer a 2000 call, a
//      complete set answers any limit, and a smaller fetch that finishes last
//      doesn't replace a bigger cached set.
//   5. cacheDestination fails (no badge) when the 2000 fetch fails, even with
//      a truncated 200 set in the cache.
//   6. perf_summary request kinds add up to wikiRequests.
//   7. The User-Agent takes its contact email from WIKI_CONTACT_EMAIL, and
//      drops a value that isn't a plain ASCII address.

const fs = require('fs');
const path = require('path');
const https = require('https');
const { EventEmitter } = require('events');

process.env.WIKI_CONTACT_EMAIL = 'contact@example.com';

const say = (...a) => process.stdout.write(a.join(' ') + '\n');
const LATENCY_MS = 20;

// ── Fake, case-sensitive Wikipedia ──
// MediaWiki uppercases the first letter of a title and nothing else.
const mwTitle = t => { const s = String(t).replace(/_/g, ' '); return s.charAt(0).toUpperCase() + s.slice(1); };
const fake = {
  links: new Map(),       // exact title -> outgoing link titles
  backlinks: new Map(),   // exact title -> backlink titles
  redirectsTo: new Map(), // exact title -> titles that redirect to it
  fail: new Map(),        // `${kind}:${title}:${bllimit}` -> 429s left to answer
  slowLimit: new Map(),   // bllimit -> extra latency (ms)
  requests: [],           // { kind, title, bllimit, ua }
};
function lookupExact(map, title) { return map.get(mwTitle(title)); }
// A title that only differs in case from a real page: the real API answers
// with a redirect stub of that spelling that links to the real page.
function caseStubTarget(title) {
  const want = mwTitle(title).toLowerCase();
  for (const real of new Set([...fake.links.keys(), ...fake.backlinks.keys()])) {
    if (real.toLowerCase() === want && real !== mwTitle(title)) return real;
  }
  return null;
}
function respond(p) {
  const title = p.titles || p.bltitle || '';
  if (p.list === 'backlinks') {
    const all = lookupExact(fake.backlinks, title) || []; // wrong case: 0 backlinks
    const from = Number(p.blcontinue || 0);
    const n = Number(p.bllimit);
    const page = all.slice(from, from + n);
    const out = { query: { backlinks: page.map(t => ({ ns: 0, title: t })) } };
    if (from + n < all.length) out.continue = { blcontinue: String(from + n), continue: '-||' };
    return out;
  }
  const pageOf = (t, extra) => ({ query: { pages: { 1: { ns: 0, title: t, ...extra } } } });
  if (p.prop === 'links') {
    let links = lookupExact(fake.links, title);
    let shown = mwTitle(title);
    if (!links) {
      const real = caseStubTarget(title);
      // redirects=1 follows the stub to the real page, like the real API.
      if (real && p.redirects === '1') { links = fake.links.get(real) || []; shown = real; }
      else links = real ? [real] : ['Generic link'];
    }
    if (p.pltitles) links = links.filter(l => mwTitle(l) === mwTitle(p.pltitles));
    return pageOf(shown, { links: links.map(t => ({ ns: 0, title: t })) });
  }
  if (p.prop === 'redirects') {
    const r = lookupExact(fake.redirectsTo, title) || [];
    return pageOf(mwTitle(title), r.length ? { redirects: r.map(t => ({ ns: 0, title: t })) } : {});
  }
  return pageOf(mwTitle(title), {}); // redirect resolution: not a redirect
}
const realGet = https.get;
https.get = function (url, opts, cb) {
  const u = new URL(String(url));
  if (!/(^|\.)(wikipedia|wikimedia)\.org$/.test(u.hostname)) return realGet.apply(this, arguments);
  const p = Object.fromEntries(u.searchParams);
  const kind = p.list === 'backlinks' ? 'backlinks' : p.prop === 'links' ? (p.pltitles ? 'probe' : 'links') : p.prop || (p.redirects ? 'redirect' : 'other');
  const title = (p.titles || p.bltitle || '').replace(/_/g, ' ');
  fake.requests.push({ kind, title, bllimit: p.bllimit, redirects: p.redirects, ua: opts?.headers?.['User-Agent'] });
  const req = new EventEmitter();
  req.setTimeout = () => req;
  req.destroy = () => req;
  const failKey = `${kind}:${title}:${p.bllimit}`;
  setTimeout(() => {
    const res = new EventEmitter();
    const fails = fake.fail.get(failKey) || 0;
    if (fails > 0) fake.fail.set(failKey, fails - 1);
    res.statusCode = fails > 0 ? 429 : 200;
    res.headers = {};
    res.complete = true;
    cb(res);
    res.emit('data', fails > 0 ? 'Too many requests' : JSON.stringify(respond(p)));
    res.emit('end');
  }, LATENCY_MS + (fake.slowLimit.get(p.bllimit) || 0));
  return req;
};

// ── Load server.js with the internals these tests need ──
const serverPath = path.join(__dirname, '..', 'server.js');
const internals = [
  'linkCache', 'backlinkCache', 'cacheKey', 'cacheGet', 'flushPerfSummary', 'WIKI_USER_AGENT',
  'backlinksCover', 'sampleWikiTitles', 'addWikiTitle', 'finishWikiTitles', 'rememberWikiTitle',
  'cacheDestination', 'computeDistance', 'getBacklinks', 'getPageLinks', 'isLegalMove',
];
function loadServer(suffix) {
  const patched = fs.readFileSync(serverPath, 'utf8').replace(/^module\.exports = \{/m, 'module.exports = {\n' +
    internals.map(n => `  ${n}: typeof ${n} === 'undefined' ? undefined : ${n},`).join('\n'));
  const tmp = path.join(path.dirname(serverPath), `_testTitleCase_patched${suffix}.cjs`);
  fs.writeFileSync(tmp, patched);
  try { return require(tmp); } finally { fs.unlinkSync(tmp); }
}
const s = loadServer('');
if (!process.argv.includes('--verbose')) { console.log = () => {}; console.error = () => {}; }

let pass = 0, fail = 0;
const ok = (label, cond) => { say((cond ? '  ✅ ' : '  ❌ ') + label); cond ? pass++ : fail++; };
const reqsFor = (kind, title) => fake.requests.filter(r => r.kind === kind && r.title === title);
// A backlinks request whose title differs from a real page only in case: the
// request the bug sent. (A links request for one is fine now: it follows the
// redirect; that is checked by what lands in the cache.)
const wrongCaseBacklinks = () => fake.requests.filter(r => r.kind === 'backlinks' && caseStubTarget(r.title));

(async () => {
  // Shared fixture. "Start" links to pages whose titles have inner capitals.
  fake.links.set('Start', ['Nazi Germany', 'Cinema of the United States', 'Apple Inc.', 'Spain']);
  fake.links.set('Nazi Germany', ['Berlin', 'Adolf Hitler']);
  fake.links.set('Cinema of the United States', ['Hollywood']);
  fake.links.set('Apple Inc.', ['Steve Jobs']);
  fake.links.set('Spain', ['Madrid']);
  // Destination "Finish": its backlinks (hop1) have inner capitals too, plus
  // one of its own redirects ("FINISH line"), which hop2 must skip.
  fake.backlinks.set('Finish', ['Berlin', 'Albert Einstein', 'United States Navy', 'FINISH line']);
  fake.redirectsTo.set('Finish', ['FINISH line']);
  fake.backlinks.set('FINISH line', ['Redirect only page']);
  fake.backlinks.set('United States Navy', ['Pearl Harbor', 'USS Enterprise']);
  fake.backlinks.set('Berlin', ['Germany', 'Brandenburg Gate']);
  // More than one 200-limit page, so its hop2 fetch is truncated and its
  // later destination build must fetch again.
  fake.backlinks.set('Albert Einstein', ['Princeton University'].concat(Array.from({ length: 450 }, (_, i) => `Physics topic ${i}`)));
  for (let i = 0; i < 450; i++) fake.backlinks.set(`Physics topic ${i}`, [`Lab ${i}`]);

  say('── 1. Link sets keep the real spelling of every title ──');
  const startLinks = await s.getPageLinks('Start');
  ok('keys stay lower case (membership checks unchanged)', startLinks.has('nazi germany') && startLinks.has('apple inc.'));
  ok(`only titles the key can't rebuild are stored (${JSON.stringify(startLinks.wikiCase)})`,
    startLinks.wikiCase === 'Nazi_Germany\nCinema_of_the_United_States\nApple_Inc.');
  const all = s.sampleWikiTitles(startLinks, 10).sort();
  ok(`sampleWikiTitles returns every member as its real title (${JSON.stringify(all)})`,
    JSON.stringify(all) === JSON.stringify(['Apple_Inc.', 'Cinema_of_the_United_States', 'Nazi_Germany', 'Spain']));
  const picked = s.sampleWikiTitles(startLinks, 2, k => k !== 'spain');
  ok(`sampleWikiTitles honors n and keep (${JSON.stringify(picked)})`, picked.length === 2 && !picked.includes('Spain'));
  const big = new Set(); const pend = new Map();
  for (let i = 0; i < 1000; i++) s.addWikiTitle(big, `Some Title ${i}`, pend);
  s.finishWikiTitles(big, pend);
  const seen = new Set();
  for (let round = 0; round < 60; round++) s.sampleWikiTitles(big, 20, k => !seen.has(k)).forEach(t => seen.add(t.replace(/_/g, ' ').toLowerCase()));
  ok(`draws reach the whole set, not a fixed subset (${seen.size} of 1000 after 60 draws of 20)`, seen.size === 1000);
  s.rememberWikiTitle(startLinks, 'Real Madrid CF');
  ok('a repaired member keeps its real spelling', startLinks.has('real madrid cf') && s.sampleWikiTitles(startLinks, 20).includes('Real_Madrid_CF'));
  startLinks.delete('real madrid cf');

  say('── 2. computeDistance live verification fetches real titles ──');
  // hop1 = { berlin }; no hop2. Start → Nazi Germany → Berlin → Finish is 3
  // hops, provable only by fetching "Nazi_Germany"'s links.
  const destData = { hop1: new Set(['berlin']), hop2: new Set(), aliases: new Set(['finish']) };
  let before = fake.requests.length;
  const d = await s.computeDistance('Start', 'Finish', destData, 'en', { left: 20 });
  const fetched = fake.requests.slice(before).filter(r => r.kind === 'links').map(r => r.title);
  ok(`proves the 3-hop path through Nazi Germany (got ${d})`, d === 3);
  ok(`fetched titles are real (${JSON.stringify(fetched)})`, fetched.length > 0 && fetched.every(t => !caseStubTarget(t)));
  ok('the cache now holds the real Nazi Germany links, not a stub',
    s.cacheGet(s.linkCache, s.cacheKey('en', 'Nazi_Germany'))?.has('berlin'));
  before = fake.requests.length;
  const again = await s.computeDistance('Start', 'Finish', destData, 'en', { left: 20 });
  ok(`a second check finds that path in the cache, without a request (got ${again})`, again === 3 && fake.requests.length === before);
  // Review finding: a fixed 64-title sample ran out after ~3 checks. 100
  // outlinks, one path through a random one: 20 new fetches per check must
  // find it within 5 checks, every time.
  const mids = Array.from({ length: 100 }, (_, i) => `Wide Mid ${i}`);
  fake.links.set('Wide Start', mids);
  mids.forEach(m => fake.links.set(m, ['Nowhere Else']));
  const via = mids[Math.floor(Math.random() * 100)];
  fake.links.set(via, ['Wide Hub']);
  const wideDest = { hop1: new Set(['wide hub']), hop2: new Set(), aliases: new Set(['wide finish']) };
  let found = 0, checks = 0;
  for (; checks < 5 && found !== 3; checks++) found = await s.computeDistance('Wide Start', 'Wide Finish', wideDest, 'en', { left: 20 });
  ok(`repeated checks keep reaching new links (found 3 after ${checks} checks via ${via})`, found === 3);
  // Review finding: a case-variant redirect spelling. "Cinema Of The United
  // States" is the only spelling the page links; fetched, it must give the
  // real page's links, and they are cached for the real page too.
  fake.links.set('Variant Start', ['Cinema Of The United States']);
  const filmDest = { hop1: new Set(['hollywood']), hop2: new Set(), aliases: new Set(['film finish']) };
  s.linkCache.delete(s.cacheKey('en', 'Cinema of the United States'));
  const dv = await s.computeDistance('Variant Start', 'Film Finish', filmDest, 'en', { left: 20 });
  const cinema = s.cacheGet(s.linkCache, s.cacheKey('en', 'Cinema of the United States'));
  ok(`a redirect spelling is followed (distance ${dv}, cached ${JSON.stringify(cinema && [...cinema])})`, dv === 3 && cinema?.has('hollywood'));
  ok('link fetches ask Wikipedia to follow redirects', fake.requests.filter(r => r.kind === 'links').every(r => r.redirects === '1'));

  say('── 3. cacheDestination hop2 asks for real titles ──');
  before = fake.requests.length;
  const dest = await s.cacheDestination('Finish');
  ok(`hop1 is complete (${dest.hop1.size})`, dest.hop1.size === 4);
  ok('hop2 holds backlinks of the inner-capital hop1 members',
    dest.hop2.has('pearl harbor') && dest.hop2.has('princeton university'));
  ok(`no backlinks request used a wrong-case title (${JSON.stringify(wrongCaseBacklinks().map(r => r.title))})`, wrongCaseBacklinks().length === 0);
  ok('the destination\'s own redirect is not sampled for hop2', reqsFor('backlinks', 'FINISH line').length === 0 && !dest.hop2.has('redirect only page'));
  // The prod bug: Albert Einstein was a hop2 sample (200-limit fetch, and with
  // the old code an empty one), then a destination. Its hop1 must be full.
  const einstein = await s.cacheDestination('Albert_Einstein');
  ok(`a former hop1 member gets its full hop1 as a destination (${einstein.hop1.size} of 451)`, einstein.hop1.size === 451);

  say('── 4. Backlink cache respects the fetch limit ──');
  fake.backlinks.set('Spain', Array.from({ length: 600 }, (_, i) => `Spanish thing ${i}`));
  const spain200 = await s.getBacklinks('Spain', 200);
  ok(`200-limit fetch is truncated (size ${spain200.size}, truncated ${spain200.truncated})`, spain200.size === 200 && spain200.truncated === true);
  ok('a truncated 200 set does not cover 2000', !s.backlinksCover(spain200, 2000) && s.backlinksCover(spain200, 150));
  const spain2000 = await s.getBacklinks('Spain', 2000);
  ok(`2000-limit call refetches instead of reusing the 200 set (size ${spain2000.size})`, spain2000.size === 600 && !spain2000.truncated);
  const n0 = reqsFor('backlinks', 'Spain').length;
  const spainAgain = await s.getBacklinks('Spain', 200);
  ok('a complete set answers a smaller limit from the cache (no request)', reqsFor('backlinks', 'Spain').length === n0 && spainAgain.size === 600);
  fake.backlinks.set('Tiny', ['A', 'B', 'C']);
  await s.getBacklinks('Tiny', 200);
  const n1 = reqsFor('backlinks', 'Tiny').length;
  const tiny = await s.getBacklinks('Tiny', 2000);
  ok('a complete small set answers a bigger limit from the cache (no request)', reqsFor('backlinks', 'Tiny').length === n1 && tiny.size === 3);
  // Race: the 2000 fetch and a slower 200 fetch of the same page at once.
  fake.backlinks.set('Racey', Array.from({ length: 700 }, (_, i) => `Race item ${i}`));
  fake.slowLimit.set('200', 1500);
  await Promise.all([s.getBacklinks('Racey', 2000), s.getBacklinks('Racey', 200)]);
  fake.slowLimit.clear();
  const racey = s.cacheGet(s.backlinkCache, s.cacheKey('en', 'Racey'));
  ok(`a smaller fetch that finishes last keeps the bigger cached set (cached ${racey?.size})`, racey?.size === 700);

  // PIZZA is a redirect to another page than Pizza: its few backlinks must not
  // stand in for Pizza's.
  fake.backlinks.set('PIZZA', ['Acronyms']);
  fake.backlinks.set('Pizza', ['Naples', 'Cheese', 'Oven']);
  await s.getBacklinks('PIZZA', 200);
  const pizza = await s.getBacklinks('Pizza', 2000);
  ok(`titles that differ only in case keep their own backlinks (${JSON.stringify([...pizza])})`, pizza.size === 3 && pizza.has('naples'));

  say('── 5. A failed 2000 fetch is a failure, even with a 200 set cached ──');
  fake.backlinks.set('Flaky', Array.from({ length: 300 }, (_, i) => `Flaky item ${i}`));
  await s.getBacklinks('Flaky', 200);
  fake.fail.set('backlinks:Flaky:500', 3); // every attempt of the 2000 fetch's first page
  let err = null;
  try { await s.cacheDestination('Flaky'); } catch (e) { err = e.message; }
  ok(`cacheDestination rejects instead of using the 200 set (${err})`, /backlinks unavailable/.test(err || ''));

  say('── 6. perf_summary request counters ──');
  await s.getPageLinks('Start'); // a cache hit
  const perf = s.flushPerfSummary();
  const kinds = ['wikiReqLinks', 'wikiReqBacklinks', 'wikiReqProbe', 'wikiReqRedirect', 'wikiReqAliases', 'wikiReqOther'];
  const kindSum = kinds.reduce((a, k) => a + (perf[k] || 0), 0);
  const prioSum = ['wikiReqHigh', 'wikiReqLow', 'wikiReqBulk'].reduce((a, k) => a + (perf[k] || 0), 0);
  ok(`request kinds add up to wikiRequests (${kindSum} = ${perf.wikiRequests})`, kindSum === perf.wikiRequests && kindSum > 0);
  ok(`priority classes add up to wikiRequests (${prioSum})`, prioSum === perf.wikiRequests);
  ok(`cache counters are present (linkCacheHit ${perf.linkCacheHit}, backlinkCacheShort ${perf.backlinkCacheShort}, destBuilds ${perf.destBuilds})`,
    perf.linkCacheHit > 0 && perf.backlinkCacheShort > 0 && perf.destBuilds >= 2);

  say('── 7. User-Agent contact from WIKI_CONTACT_EMAIL ──');
  ok(`User-Agent: ${s.WIKI_USER_AGENT}`, s.WIKI_USER_AGENT === 'WikiSpeedrun/1.0 (https://wikispeedrun.io; mailto:contact@example.com)');
  ok('every Wikipedia request carried it', fake.requests.length > 0 && fake.requests.every(r => r.ua === s.WIKI_USER_AGENT));
  // A value Node can't put in a header would make every request throw.
  process.env.WIKI_CONTACT_EMAIL = 'josé@example.com';
  const s2 = loadServer('_bad_email');
  ok(`a non-ASCII value is dropped (${s2.WIKI_USER_AGENT})`, s2.WIKI_USER_AGENT === 'WikiSpeedrun/1.0 (https://wikispeedrun.io)');

  say(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { say('❌ crashed:', e.stack || e); process.exit(2); });
