// Marks each pool pair whose destination is a person (Wikidata "instance of"
// human, Q5) with destinationIsPerson. The daily uses the flag to cap how often
// a person is the destination and to ask more fame of them (see
// pickDailyPairForDate in server.js). A pair whose title Wikidata could not
// answer for is left without the flag, and the daily treats it as not a person.
//
// generatePool.js calls tagPeople() before it writes a pool. To tag a pool
// file that already exists:  node scripts/tagPeople.js [path/to/pool.json]
const fs = require('fs');
const path = require('path');
const https = require('https');

const UA = 'WikiSpeedrun/1.0 (https://wikispeedrun.io; mailto:hello@wikispeedrun.io)';
const BATCH = 50; // wbgetentities takes at most 50 titles a call
const TRIES = 4;

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': UA } }, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
        try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
      });
    });
    req.setTimeout(30000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// title (underscores) -> true / false, for every title Wikidata answered for.
async function personMap(titles, lang) {
  const out = new Map();
  const list = [...new Set(titles)];
  for (let i = 0; i < list.length; i += BATCH) {
    const chunk = list.slice(i, i + BATCH);
    const qs = new URLSearchParams({
      action: 'wbgetentities', sites: `${lang}wiki`, sitefilter: `${lang}wiki`,
      titles: chunk.map(t => t.replace(/_/g, ' ')).join('|'),
      props: 'claims|sitelinks', redirects: 'yes', format: 'json',
    });
    let data = null;
    for (let attempt = 0; attempt < TRIES && !data; attempt++) {
      try { data = await getJson(`https://www.wikidata.org/w/api.php?${qs}`); }
      catch (e) { if (attempt === TRIES - 1) console.error(`  wikidata batch failed: ${e.message}`); else await sleep(2000 * (attempt + 1)); }
    }
    if (!data) continue;
    for (const e of Object.values(data.entities || {})) {
      const title = e.sitelinks?.[`${lang}wiki`]?.title;
      if (!title) continue;
      const p31 = (e.claims?.P31 || []).map(c => c.mainsnak?.datavalue?.value?.id);
      out.set(title.replace(/ /g, '_'), p31.includes('Q5'));
    }
  }
  return out;
}

// Sets destinationIsPerson on pool.pairs in place. Returns counts for logs.
async function tagPeople(pool, lang = pool.lang || 'en') {
  const people = await personMap(pool.pairs.map(p => p.destination), lang);
  let person = 0, unknown = 0;
  for (const p of pool.pairs) {
    if (!people.has(p.destination)) { delete p.destinationIsPerson; unknown++; continue; }
    p.destinationIsPerson = people.get(p.destination);
    if (p.destinationIsPerson) person++;
  }
  return { person, unknown, total: pool.pairs.length };
}

module.exports = { tagPeople };

if (require.main === module) {
  const file = process.argv[2] || path.join(__dirname, '..', 'data', 'puzzlePool.en.json');
  const pool = JSON.parse(fs.readFileSync(file, 'utf8'));
  tagPeople(pool).then(({ person, unknown, total }) => {
    fs.writeFileSync(file, JSON.stringify(pool, null, 2) + '\n');
    console.log(`${path.basename(file)}: ${person} of ${total} pairs have a person as destination (${unknown} unknown)`);
    if (unknown > 0) process.exitCode = 1;
  }).catch(e => { console.error(e); process.exit(1); });
}
