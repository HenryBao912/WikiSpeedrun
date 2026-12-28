const http = require('http');
const https = require('https');
const net = require('net');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const url = require('url');
const zlib = require('zlib');
const { AsyncLocalStorage } = require('async_hooks');
const { cleanPlayerName } = require('./nameFilter');
const { EXPLICIT_RE, isExplicitTitle } = require('./safeTitles');

// ─── Game State ───
const rooms = new Map();
const players = new Map(); // playerId -> { res (SSE), roomCode, name, visitorId }

// Disconnect grace: when an SSE drops we don't tear down the player + room
// immediately. EventSource auto-reconnects on transient network blips, tab
// backgrounding, or browser sleep; without a grace window the only player in
// a singleplayer room is evicted, the room is GC'd, and every subsequent
// navigate from the (auto-reconnected) client hits no_room. 30s comfortably
// covers normal reconnects without leaving zombie rooms around for long.
const DISCONNECT_GRACE_MS = 30_000;
const pendingDisconnects = new Map(); // playerId -> timeoutId

// Per-player token bucket for /action. Handlers fan out to Wikipedia (navigate
// → getPageLinks/computeDistance; marathon target picks) and grow in-memory
// state (rooms, recentPicks), so an authenticated client without a cap could
// amplify load on Wikipedia (risking our User-Agent getting rate-limited) or
// exhaust memory. Generous burst for legit play (humans click a few/sec);
// sustained spam is throttled. Buckets are dropped in handleDisconnect.
const actionBuckets = new Map(); // playerId -> { tokens, last }
const ACTION_BUCKET_MAX = 30;
const ACTION_REFILL_PER_SEC = 10;
// Global ceiling on concurrent SSE sessions. A backstop against the players Map
// (and its sockets) growing without bound under a connection flood. Generous —
// real load is nowhere near this — and reconnects are always allowed through so
// a live player is never bounced when we're near the cap.
const MAX_SSE_CONNECTIONS = 5000;
// And per address (see ipLimitKey), so one address can't take all of those
// places. High on purpose: a school shares one address, a room holds 30, so
// several full classes with spare tabs must fit.
const MAX_SSE_PER_IP = Number(process.env.MAX_SSE_PER_IP) || 200; // env override for tests
// Counted from the player records themselves (grace period included), so there
// is no second counter to drift. At most 5000 entries, only on a new session.
function sseSessionsFor(key) {
  let n = 0;
  for (const p of players.values()) if (p.ipKey === key) n++;
  return n;
}
let sseIpCapLoggedAt = 0;
function allowAction(playerId) {
  const now = Date.now();
  let b = actionBuckets.get(playerId);
  if (!b) { b = { tokens: ACTION_BUCKET_MAX, last: now }; actionBuckets.set(playerId, b); }
  // Clamp elapsed to >= 0: Date.now() is wall-clock and can step backwards
  // (NTP correction, VM migration), which would otherwise SUBTRACT tokens and
  // spuriously 429 a legit player.
  const elapsed = Math.max(0, now - b.last);
  b.tokens = Math.min(ACTION_BUCKET_MAX, b.tokens + (elapsed / 1000) * ACTION_REFILL_PER_SEC);
  b.last = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

// Per-IP token bucket for the public /clientlog error-reporting endpoint, so a
// buggy loop or a malicious client can't flood logs/Discord. ~30 reports/min
// sustained, burst of 10. Map is bounded (evict oldest) since there's no
// disconnect event to clean it.
const clientLogBuckets = new Map(); // ip -> { tokens, last }
const CLIENTLOG_BUCKET_MAX = 10;
const CLIENTLOG_REFILL_PER_SEC = 0.5;
function allowClientLog(ip) {
  const now = Date.now();
  let b = clientLogBuckets.get(ip);
  if (!b) {
    if (clientLogBuckets.size > 5000) { const oldest = clientLogBuckets.keys().next().value; if (oldest !== undefined) clientLogBuckets.delete(oldest); }
    b = { tokens: CLIENTLOG_BUCKET_MAX, last: now };
    clientLogBuckets.set(ip, b);
  }
  const elapsed = Math.max(0, now - b.last);
  b.tokens = Math.min(CLIENTLOG_BUCKET_MAX, b.tokens + (elapsed / 1000) * CLIENTLOG_REFILL_PER_SEC);
  b.last = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

// Browser/extension noise that isn't a real app bug — dropped on BOTH client and
// server so it never logs or pings: cross-origin "Script error." (no detail),
// the benign ResizeObserver loop warning, and errors originating in extensions.
function isNoiseClientError(message) {
  if (!message) return true;
  return message === 'Script error.'
    || /ResizeObserver loop/i.test(message)
    || /-extension:\/\//i.test(message)
    // Third-party scripts injected into our page by extensions / in-app browsers
    // that report against us but aren't our code: Firefox-iOS content scripts,
    // wallet injectors, Dark Reader, Grammarly-style distributors, a Safari ext.
    // These tokens never appear in first-party code, so matching them is safe.
    || /__firefox__|window\.ethereum|\bDarkReader\b|EmptyRanges|runtime\.sendMessage|Distributor\.getValue/i.test(message);
}

// Is this stack from a script that isn't ours but reports under our page's
// address? A browser can inject one natively (Chrome on iOS does, with Google
// Translate), and Safari then gives its frames our URL. Told apart by position,
// not message: most "our page" frames lie outside the HTML we serve. Only used
// for reports from the current build; these are still logged.
function isForeignStack(stack, host) {
  if (typeof stack !== 'string') return false;
  let own = 0, outside = 0;
  const frames = stack.split('\n');
  // The page sends the first 1000 characters: the last frame of a full-length
  // stack may have lost digits of its column, so it isn't counted.
  if (stack.length >= 1000) frames.pop();
  for (const frame of frames) {
    // "fn@url:line:col" (Safari, Firefox) or "at fn (url:line:col)" (Chrome).
    // A frame cut off before its column doesn't match either.
    const m = /(https?:\/\/\S+?):(\d+):(\d+)\)?\s*$/.exec(frame);
    if (!m) continue;
    let at;
    try { at = new URL(m[1]); } catch (_) { continue; }
    if (at.host !== host && at.host !== 'wikispeedrun.io') continue;
    const route = at.pathname.replace(/(.)\/+$/, '$1');
    if (!(pageVariants.has(route) || route === '/index.html' || /^\/r\/[0-9a-f]{5}$/i.test(route))) continue;
    own++;
    const line = Number(m[2]), column = Number(m[3]);
    if (!(line >= 1 && line <= pageLineLengths.length && column <= pageLineLengths[line - 1] + 1)) outside++;
  }
  return outside * 2 > own;
}

// Structured session logging. Each call writes a single JSON line to stdout,
// which Railway captures and lets us grep/jq later. Free-form data field;
// always includes ISO timestamp + event name.
function logEvent(event, data = {}) {
  try {
    console.log(JSON.stringify({ t: new Date().toISOString(), event, ...data }));
  } catch (e) {
    console.error('logEvent failed:', e.message);
  }
}

// ─── Performance summary ───
// One `perf_summary` log line every PERF_SUMMARY_MS with percentiles of what a
// player waits on (navigate = the server's click check), the Wikipedia queue
// wait split by priority, Wikipedia response time, 429s, and the deepest the
// queue got. Samples are a bounded reservoir, so memory stays flat however
// busy it gets. Nothing is logged for an idle window.
const PERF_SUMMARY_MS = Number(process.env.PERF_SUMMARY_MS) || 10 * 60 * 1000; // env override for load tests
const PERF_RESERVOIR = 2000;
let perfWindow = { samples: {}, seen: {}, counts: {}, max: {} };
function perfSample(name, ms) {
  const w = perfWindow;
  const arr = (w.samples[name] ||= []);
  const seen = (w.seen[name] = (w.seen[name] || 0) + 1);
  if (arr.length < PERF_RESERVOIR) arr.push(ms);
  else { const i = Math.floor(Math.random() * seen); if (i < PERF_RESERVOIR) arr[i] = ms; }
}
function perfCount(name) { perfWindow.counts[name] = (perfWindow.counts[name] || 0) + 1; }
function perfMax(name, v) { if (!(perfWindow.max[name] >= v)) perfWindow.max[name] = v; }
function perfPercentiles(arr) {
  const a = [...arr].sort((x, y) => x - y);
  const q = (p) => a[Math.min(a.length - 1, Math.floor(p * a.length))];
  return { n: a.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: a[a.length - 1] };
}
function flushPerfSummary() {
  const w = perfWindow;
  perfWindow = { samples: {}, seen: {}, counts: {}, max: {} };
  if (!Object.keys(w.samples).length && !Object.keys(w.counts).length) return null;
  const out = { windowMin: PERF_SUMMARY_MS / 60000, ...w.counts, ...w.max };
  for (const [name, arr] of Object.entries(w.samples)) {
    out[name] = { ...perfPercentiles(arr), n: w.seen[name] };
  }
  logEvent('perf_summary', out);
  return out;
}
const perfSummaryTimer = setInterval(flushPerfSummary, PERF_SUMMARY_MS);
perfSummaryTimer.unref?.();

// ─── Last-resort crash safety ───
// Without these, a single stray throw or unhandled promise rejection takes down
// the whole process — and with it every in-memory game + open SSE connection
// (Node ≥15 exits on an unhandled rejection by default). We log full context and
// KEEP RUNNING: for a real-time game, surviving a localized bug beats dropping
// everyone. A crash-loop guard still exits cleanly if errors cascade, so a truly
// wedged process restarts (Railway) instead of spewing forever. The handlers
// themselves must never throw.
function shortStack(err) {
  const s = err && err.stack ? String(err.stack) : null;
  return s ? s.split('\n').slice(0, 8).join('\n') : null;
}

// Optional Discord crash alert. Set DISCORD_WEBHOOK_URL in the environment and a
// GENUINE crash (uncaught_exception / unhandled_rejection) pings the channel.
// Expected/handled errors (429s, illegal_move, start_rejected_sparse) never
// reach recordFatal, so this is signal-only. De-duped per error signature with a
// 5-minute cooldown, so a repeating bug — or a crash loop — can't flood the
// channel or trip Discord's own webhook rate limit. Fire-and-forget; the alert
// path must never throw or block the crash handler.
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL || '';
const DISCORD_COOLDOWN_MS = 5 * 60 * 1000;
const _discordSent = new Map(); // signature -> lastSentMs
// Global outbound token bucket. The per-signature cooldown collapses *repeats*,
// but a flood of *distinct* signatures (e.g. an abusive client POSTing varied
// messages to the public /clientlog) would each pass it. This caps total webhook
// POSTs to ~12/min regardless of signature, keeping us well under Discord's own
// ~30/min webhook limit so the alert channel can never be flooded. Genuine
// distinct crashes are rare, so legitimate alerts are unaffected.
const _webhook = { tokens: 12, last: 0, MAX: 12, refillPerSec: 0.2 };
function allowWebhook() {
  const now = Date.now();
  if (!_webhook.last) _webhook.last = now;
  _webhook.tokens = Math.min(_webhook.MAX, _webhook.tokens + (Math.max(0, now - _webhook.last) / 1000) * _webhook.refillPerSec);
  _webhook.last = now;
  if (_webhook.tokens < 1) return false;
  _webhook.tokens -= 1;
  return true;
}
// Shared Discord poster: de-dupes by `sig` (5-min cooldown), globally rate-caps,
// bounds the map, and is fire-and-forget + never-throw. Used for both server
// crashes and client errors so a recurring issue pings once, not every time.
function notifyDiscord(emoji, kind, sig, text) {
  if (!DISCORD_WEBHOOK_URL) return;
  try {
    const now = Date.now();
    if (_discordSent.has(sig) && now - _discordSent.get(sig) < DISCORD_COOLDOWN_MS) return;
    if (!allowWebhook()) return; // global flood cap — don't mark sent, so it can fire later
    _discordSent.set(sig, now);
    if (_discordSent.size > 300) {
      for (const [k, t] of _discordSent) if (now - t > DISCORD_COOLDOWN_MS) _discordSent.delete(k);
      // Backstop: a burst of unique sigs can outrun cooldown-based eviction, so
      // hard-cap by dropping oldest (insertion-order) entries.
      while (_discordSent.size > 300) {
        const oldest = _discordSent.keys().next().value;
        if (oldest === undefined) break;
        _discordSent.delete(oldest);
      }
    }
    // `text` can contain attacker-supplied client-error fields (/clientlog is a
    // public POST). Neutralize backtick runs so it can't escape the ``` code
    // fence, and set allowed_mentions:{parse:[]} so an "@everyone" in the body
    // can never ping the channel. `kind` is always a fixed internal constant.
    const safe = String(text).slice(0, 1800).replace(/`/g, 'ˋ');
    const body = JSON.stringify({
      content: `${emoji} **WikiSpeedrun** \`${kind}\`\n\`\`\`\n${safe}\n\`\`\``,
      allowed_mentions: { parse: [] },
    });
    // Pass the URL straight to https.request so Node resolves host/port/path
    // (Discord is always :443, but this stays correct for any webhook URL).
    const req = https.request(DISCORD_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    });
    req.on('error', () => {});            // never surface an alert failure
    req.setTimeout(5000, () => req.destroy());
    req.write(body);
    req.end();
  } catch (_) { /* alerting must never break anything */ }
}
function notifyDiscordCrash(kind, err) {
  const msg = (err && err.message) ? err.message : String(err);
  const frame = (err && err.stack ? String(err.stack).split('\n')[1] : '') || '';
  notifyDiscord('🔴', kind, `${kind}|${msg}|${frame.trim()}`, `${msg}\n${shortStack(err) || ''}`);
}

let _uncaughtTimes = [];
function recordFatal(kind, err) {
  try {
    logEvent(kind, {
      message: (err && err.message) ? err.message : String(err),
      name: (err && err.name) || null,
      stack: shortStack(err),
    });
  } catch (_) { /* logging must never re-throw */ }
  notifyDiscordCrash(kind, err);
  const now = Date.now();
  _uncaughtTimes = _uncaughtTimes.filter(t => now - t < 10000);
  _uncaughtTimes.push(now);
  if (_uncaughtTimes.length > 50) {
    try { logEvent('crash_loop_exit', { count: _uncaughtTimes.length, windowMs: 10000 }); } catch (_) {}
    process.exit(1); // cascading failures — let the platform restart clean
  }
}
process.on('uncaughtException', (err) => recordFatal('uncaught_exception', err));
process.on('unhandledRejection', (reason) => recordFatal('unhandled_rejection', reason));

// ─── Real-user analytics: Postgres event store + GA4 Measurement Protocol ───
// Three IDs: visitorId (persistent per browser, minted client-side) identifies a
// human over time and is the Postgres source-of-truth key; gaClientId (GA's own
// cookie id when gtag wasn't blocked, else the visitorId) is the GA4 client_id so
// non-blocked users stitch to their existing GA identity instead of double-
// counting; playerId (per SSE session) is one game session. Key events are
// written to Postgres (unblockable) AND mirrored to GA4 via the Measurement
// Protocol so ad-blocked users — who never load the GA tag — still count. The
// server-side mirror tags hits delivery:'server' (it fires for EVERYONE); the
// client gtag tags delivery:'client'. EVERYTHING here is best-effort: a DB or GA
// failure is logged and swallowed, never thrown into the request/gameplay path.
// Secrets come from env only.
const DATABASE_URL = process.env.DATABASE_URL || '';
const GA_MEASUREMENT_ID = process.env.GA_MEASUREMENT_ID || '';
const GA_API_SECRET = process.env.GA_API_SECRET || '';
const GA_ENABLED = !!(GA_MEASUREMENT_ID && GA_API_SECRET);

let pgPool = null;
function pgSslConfig(connStr) {
  if (process.env.PGSSL === 'disable') return false;
  if (process.env.PGSSL === 'require') return { rejectUnauthorized: false };
  // Internal/loopback hosts (Railway private network, localhost) don't use TLS;
  // managed/public endpoints do but often present a self-signed chain.
  if (/localhost|127\.0\.0\.1|\.railway\.internal/.test(connStr)) return false;
  return { rejectUnauthorized: false };
}
if (DATABASE_URL) {
  try {
    const { Pool } = require('pg');
    pgPool = new Pool({
      connectionString: DATABASE_URL,
      ssl: pgSslConfig(DATABASE_URL),
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
      // A DB that accepts connections and then hangs held all 5 clients
      // forever; every later write then failed after the 5 s connect wait.
      // query_timeout is a client-side timer: the query fails and the pool
      // drops that connection. (No server-side statement_timeout: as a
      // start-up option a pooler such as PgBouncer can refuse it and fail
      // every connection, and our queries are single-row writes.)
      query_timeout: 8000,
    });
    // A pool 'error' (idle client dropped by the server) is emitted on the pool,
    // not a query — without this listener it would crash the process.
    pgPool.on('error', (e) => logEvent('analytics_pool_error', { message: e.message }));
    initEventsTable();
  } catch (e) {
    console.error('Analytics: pg init failed — DB logging disabled:', e.message);
    logEvent('analytics_init_failed', { message: e.message });
    pgPool = null;
  }
} else {
  console.log('Analytics: DATABASE_URL not set — Postgres event logging disabled.');
}

async function initEventsTable() {
  if (!pgPool) return;
  try {
    await pgPool.query(`
      create table if not exists events (
        id bigserial primary key,
        visitor_id text not null,
        player_id text,
        event text not null,
        lang text, mode text, room_code text,
        meta jsonb,
        ts timestamptz not null default now()
      )`);
    await pgPool.query(`create index if not exists events_vid_ts on events (visitor_id, ts)`);
    await pgPool.query(`create index if not exists events_event_ts on events (event, ts)`);
    logEvent('analytics_ready', {});
  } catch (e) {
    console.error('Analytics: events table init failed:', e.message);
    logEvent('analytics_table_init_failed', { message: e.message });
  }
  await initDailyResults();
}

// ─── Daily leaderboard persistence ───
// One row per (date, anonId): the player's first attempt, as on the board.
// The in-memory board stays the source for reads; this is write-through plus
// a reload at boot. Every failure is logged and swallowed, like analytics.
let dailyResultsReady = false;
let dailyInit = null; // the run in progress; shutdown waits for it
let dailyRetryTimer = null;
let dailyRetryMs = 5000; // doubles to a minute while Postgres stays away
function initDailyResults() {
  if (!dailyInit && pgPool && !dailyResultsReady) dailyInit = runDailyInit().finally(() => { dailyInit = null; });
  return dailyInit || Promise.resolve();
}
async function runDailyInit() {
  clearTimeout(dailyRetryTimer);
  try {
    await pgPool.query(`
      create table if not exists daily_results (
        date date not null,
        anon_id text not null,
        name text not null,
        country text,
        won boolean not null,
        steps integer not null,
        time_ms bigint,
        closest_hops integer,
        path jsonb not null default '[]',
        ts timestamptz not null default now(),
        primary key (date, anon_id)
      )`);
    const cutoff = utcDateStr(new Date(Date.now() - MAX_LEADERBOARD_RETENTION_DAYS * 24 * 60 * 60 * 1000));
    const { rows } = await pgPool.query(
      `select to_char(date, 'YYYY-MM-DD') as date, anon_id, name, country, won, steps, time_ms, closest_hops, path,
              (extract(epoch from ts) * 1000)::bigint as ts
         from daily_results where date >= $1`, [cutoff]);
    const stored = new Set();
    for (const r of rows) {
      stored.add(`${r.date}|${r.anon_id}`);
      let board = dailyLeaderboards.get(r.date);
      if (!board) { board = []; dailyLeaderboards.set(r.date, board); }
      const entry = {
        anonId: r.anon_id, name: r.name, country: r.country, won: r.won, steps: r.steps,
        timeMs: r.time_ms == null ? null : Number(r.time_ms),
        closestHops: r.closest_hops, path: Array.isArray(r.path) ? r.path : [], ts: Number(r.ts),
      };
      // A stored row is that id's first attempt. One already on the board was
      // played while we couldn't read the table, so it is a replay.
      const at = board.findIndex(e => e.anonId === r.anon_id);
      if (at >= 0) board[at] = entry; else board.push(entry);
    }
    dailyResultsReady = true;
    // Write what was played before the table was reachable. One at a time: a
    // long outage's worth at once would time out waiting for a connection.
    let saved = 0, failed = 0;
    for (const [date, board] of dailyLeaderboards) {
      if (date < cutoff) continue;
      for (const e of board.filter(x => !stored.has(`${date}|${x.anonId}`))) {
        if (await persistDailyResult(date, e)) saved++; else failed++;
      }
    }
    logEvent('daily_results_loaded', { rows: rows.length, saved, ...(failed && { failed }) });
  } catch (e) {
    console.error('Daily results: init/load failed:', e.message);
    logEvent('daily_results_init_failed', { message: e.message, retryMs: dailyRetryMs });
    dailyRetryTimer = setTimeout(initDailyResults, dailyRetryMs);
    dailyRetryTimer.unref?.(); // scripts/ require this file and must still exit
    dailyRetryMs = Math.min(dailyRetryMs * 2, 60_000);
  }
}
// Until the table is ready a result stays in memory; initDailyResults writes it.
const pendingDailyWrites = new Set(); // waited for at shutdown
function persistDailyResult(date, e, updateName = false) {
  if (!pgPool || !dailyResultsReady) return;
  const write = pgPool.query(
    `insert into daily_results (date, anon_id, name, country, won, steps, time_ms, closest_hops, path, ts)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, to_timestamp($10 / 1000.0))
     on conflict (date, anon_id) do ${updateName ? 'update set name = excluded.name' : 'nothing'}`,
    [date, e.anonId, e.name, e.country, !!e.won, e.steps,
      Number.isFinite(e.timeMs) ? Math.round(e.timeMs) : null,
      Number.isFinite(e.closestHops) ? e.closestHops : null,
      JSON.stringify(e.path || []), e.ts || Date.now()],
  ).then(() => true, (err) => { logEvent('daily_result_write_failed', { message: err.message }); return false; })
    .finally(() => pendingDailyWrites.delete(write));
  pendingDailyWrites.add(write);
  return write;
}
// The late "enter your name" step. An upsert, not an update: the name can
// arrive while the first insert is still in flight on another connection.
function persistDailyName(date, e) {
  persistDailyResult(date, e, true);
}

// visitorId is opaque and client-supplied, so validate before it ever touches a
// query parameter or a GA payload. UUIDs are 36 chars; cap at 64 to bound abuse.
function sanitizeVid(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return /^[A-Za-z0-9_-]{8,64}$/.test(s) ? s : null;
}

// GA4 client ids look like "1234567890.1234567890" (the _ga cookie's last two
// fields). Validate that exact shape before trusting a client-supplied value.
function sanitizeGaClientId(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return /^\d{1,20}\.\d{1,20}$/.test(s) ? s : null;
}

// Crawlers / link-preview fetchers / headless browsers that execute enough JS to
// fire our beacons but aren't real humans. We skip them from analytics so they
// don't inflate user counts. Deliberately conservative — better to keep a
// borderline human than to under-report. (Most non-JS bots never reach here.)
// Tightened to avoid catching humans in in-app browsers (e.g. plain "discord"
// or "preview" could appear in a webview UA) — match specific bot tokens instead.
const BOT_UA_RE = /bot\b|crawler|spider|crawl|slurp|headless|phantomjs|puppeteer|playwright|lighthouse|pingdom|uptimerobot|gtmetrix|facebookexternalhit|facebot|whatsapp|telegrambot|discordbot|slackbot|twitterbot|linkedinbot|embedly|bingpreview|redditbot|applebot|googlebot|bingbot|yandexbot|duckduckbot|baiduspider|petalbot|ahrefsbot|semrushbot|mj12bot|dotbot|prerender|python-requests|curl\/|wget|axios|node-fetch|go-http/i;
function isBotUA(ua) {
  return !!ua && BOT_UA_RE.test(ua);
}

// Resolve a visitorId from the live player record (bound at SSE connect).
function visitorIdForPlayer(playerId) {
  const p = playerId ? players.get(playerId) : null;
  return (p && p.visitorId) || null;
}

// Resolve the GA4 client id for a player: their GA cookie id if we captured it
// (so non-blocked users stitch to their existing GA identity), else the vid.
function gaClientIdForPlayer(playerId) {
  const p = playerId ? players.get(playerId) : null;
  return (p && (p.gaClientId || p.visitorId)) || null;
}

// Fire-and-forget Postgres insert. Never awaited by callers, never throws into
// them. A row needs a visitor_id (NOT NULL); if we can't resolve one we skip the
// row rather than fail — gameplay always wins over analytics.
function recordEvent(event, { visitorId, playerId = null, lang = null, mode = null, roomCode = null, meta = null } = {}) {
  if (!pgPool) return;
  try {
    const vid = visitorId || visitorIdForPlayer(playerId);
    if (!vid) return;
    // JSON.stringify can throw (circular/BigInt) — keep it inside the guard so a
    // bad meta can never throw synchronously into the gameplay path.
    const metaJson = meta ? JSON.stringify(meta) : null;
    pgPool.query(
      `insert into events (visitor_id, player_id, event, lang, mode, room_code, meta)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [vid, playerId, event, lang, mode, roomCode, metaJson],
    ).catch((e) => logEvent('analytics_insert_failed', { event, message: e.message }));
  } catch (e) {
    logEvent('analytics_insert_failed', { event, message: e && e.message });
  }
}

// Who/what a game was, for the analytics meta: a daily run, and whether the
// room had one human (solo) or several. Lets queries split the daily from
// free play and multiplayer from solo without guessing from room codes.
function gameFlags(room) {
  return { daily: !!room.daily, solo: !!room.singlePlayer, ...(safeModeOn(room) && { safe: true }) };
}

// Safe mode (host toggle in the lobby, a checkbox in solo setup): the round's
// start and targets can't be adult titles, and no one can follow a link to
// one. Dailies ignore it: the day's puzzle and board are the same for all.
function safeModeOn(room) {
  return !!room && room.safeMode && !room.daily;
}
// Tell a player whether Safe mode is on, with the pattern the client uses to
// block links before it loads them (the server enforces it on navigate too).
function safeModeMessage(room) {
  return { type: 'safe_mode_changed', on: !!room.safeMode, pattern: room.safeMode ? EXPLICIT_RE.source : null };
}
// The first explicit title among `titles`, or null.
function firstExplicitTitle(titles) {
  return titles.find(t => t && isExplicitTitle(t)) || null;
}
const SAFE_MODE_ARTICLE_ERROR = t => `Safe mode is on: "${String(t).replace(/_/g, ' ')}" isn't allowed. Pick another article.`;

// Record a room-level event once PER participant: a Postgres row keyed by that
// player's visitorId, and (when mirror) a GA4 hit keyed by their GA client id —
// so multiplayer games count every distinct human and GA4 sees one event/user.
function recordRoomEvent(room, roomCode, event, { mirror = false, lang = null, mode = null, meta = null, winnerId = null } = {}) {
  if ((!pgPool && !GA_ENABLED) || !room || !room.players) return;
  try {
    for (const [pid] of room.players) {
      recordEvent(event, { playerId: pid, roomCode, lang, mode, meta });
      if (mirror) {
        const clientId = gaClientIdForPlayer(pid);
        if (!clientId) continue;
        const params = { session_id: pid };
        if (mode) params.mode = mode;
        if (lang) params.lang = lang;
        // Number, not boolean — GA4 MP may drop boolean param values.
        if (event === 'game_over') params.won = (winnerId != null && pid === winnerId) ? 1 : 0;
        sendGA4({ clientId, name: event, params });
      }
    }
  } catch (e) {
    logEvent('analytics_room_event_failed', { event, message: e && e.message });
  }
}

// Per-IP rate limit for the public /pageview beacon — normally one per page
// load, but a hostile client could spam it into DB rows / GA hits. Burst 15,
// ~0.5/s sustained. Map is bounded (evict oldest) since there's no close event.
const pageviewBuckets = new Map();
function allowPageview(ip) {
  const now = Date.now();
  let b = pageviewBuckets.get(ip);
  if (!b) {
    if (pageviewBuckets.size > 5000) { const o = pageviewBuckets.keys().next().value; if (o !== undefined) pageviewBuckets.delete(o); }
    b = { tokens: 15, last: now };
    pageviewBuckets.set(ip, b);
  }
  b.tokens = Math.min(15, b.tokens + ((now - b.last) / 1000) * 0.5);
  b.last = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

// Per-IP daily cap on RECORDED page views (DB row + GA4 hit). The bucket above
// stops bursts but not a slow steady loop: Oct 2026, one campus IP reloaded the
// homepage every ~12s around the clock, minting a fresh visitor id each time, and
// inflated visitors ~20×. A shared school NAT legitimately sends a few dozen a day
// (busiest real IP: ~12/day), so 100 leaves real users alone. Past the cap the
// beacon still gets its 204 — it just isn't counted. Resets at UTC midnight.
const PAGEVIEW_DAILY_CAP = 100;
const pageviewDailyCounts = new Map(); // ip -> recorded page views today
let pageviewDailyDay = '';
function underPageviewDailyCap(ip) {
  const day = new Date().toISOString().slice(0, 10);
  if (day !== pageviewDailyDay) { pageviewDailyCounts.clear(); pageviewDailyDay = day; }
  const n = (pageviewDailyCounts.get(ip) || 0) + 1;
  // Bounded: past 50k distinct IPs in a day, untracked IPs are simply let through.
  if (pageviewDailyCounts.has(ip) || pageviewDailyCounts.size < 50000) pageviewDailyCounts.set(ip, n);
  return n <= PAGEVIEW_DAILY_CAP;
}

// Rate limits for the public /perf article-load beacon (one report per article
// load, from ~25% of page sessions). Per IP: a sampled session reports EVERY
// load, a fast player keeps up 20-30 loads/min through back-to-back games, and
// a campus or NAT IP carries several sessions at once. Replaying 55h of prod
// /action logs (Oct 16-18), the old burst 20 at 15/min would have cut reports
// from up to 12% of sampled sessions (8% of loads, mostly fast players and
// shared IPs); burst 40 at 30/min, ~3%. Its own bounded Map, so perf reports
// never spend a visitor's /pageview budget. Global: per-IP limits can't bound
// total volume (many sources each get a fresh bucket, and an unknown address
// gets none), so the endpoint is capped at 30 lines/min (~43k/day at most)
// whatever the source; the 120 burst absorbs a few sampled sessions peaking at
// once. Expected traffic is ~3k article_load lines/day (~2/min) next to ~18k
// app log lines/day.
const PERF_IP_MAX = 40;
const PERF_IP_REFILL_PER_SEC = 0.5;
const PERF_GLOBAL_MAX = 120;
const PERF_GLOBAL_REFILL_PER_SEC = 0.5;
const perfBuckets = new Map(); // ip -> { tokens, last }
const perfGlobalBucket = { tokens: PERF_GLOBAL_MAX, last: Date.now() };
// Reports the buckets turn away, by reason. Each one is a hole in a sampled
// session (the client's `n` shows where); these counts say whether our limits
// made it. Logged as one article_load_dropped line per 10-minute window, and
// only when nonzero (at most 144 lines/day). Flushed by the next /perf request
// rather than a timer, since scripts/ require this file and must still exit,
// so after a quiet spell a window just runs long; `since` marks its start.
// ip_limited counts requests refused before their body is read, junk included.
const PERF_DROP_WINDOW_MS = 10 * 60 * 1000;
const perfDrops = { ip_limited: 0, global_limited: 0, since: Date.now() };
function flushPerfDrops() {
  const now = Date.now();
  if (now - perfDrops.since < PERF_DROP_WINDOW_MS) return;
  if (perfDrops.ip_limited || perfDrops.global_limited) {
    logEvent('article_load_dropped', {
      ip_limited: perfDrops.ip_limited,
      global_limited: perfDrops.global_limited,
      since: new Date(perfDrops.since).toISOString(),
    });
  }
  perfDrops.ip_limited = 0;
  perfDrops.global_limited = 0;
  perfDrops.since = now;
}
function allowPerf(key) {
  let b = perfBuckets.get(key);
  if (!b) {
    if (perfBuckets.size > 5000) { const o = perfBuckets.keys().next().value; if (o !== undefined) perfBuckets.delete(o); }
    b = { tokens: PERF_IP_MAX, last: Date.now() };
    perfBuckets.set(key, b);
  }
  if (takeToken(b, PERF_IP_MAX, PERF_IP_REFILL_PER_SEC)) return true;
  perfDrops.ip_limited++;
  return false;
}
function allowPerfGlobal() {
  if (takeToken(perfGlobalBucket, PERF_GLOBAL_MAX, PERF_GLOBAL_REFILL_PER_SEC)) return true;
  perfDrops.global_limited++;
  return false;
}

// Global caps on what /pageview and /clientlog record: per-IP limits can't
// bound the total. A token is spent only on a request that would be recorded,
// so bots and junk can't use up the budget. Drops are counted and logged like
// perfDrops above.
const pageviewGlobal = { event: 'page_view_dropped', max: 300, perSec: 3, tokens: 300, last: Date.now(), dropped: 0, since: Date.now() };
const clientLogGlobal = { event: 'client_error_dropped', max: 30, perSec: 0.5, tokens: 30, last: Date.now(), dropped: 0, since: Date.now() };
function allowGlobal(cap) {
  if (takeToken(cap, cap.max, cap.perSec)) return true;
  cap.dropped++;
  return false;
}
function flushGlobalDrops(cap) {
  const now = Date.now();
  if (now - cap.since < PERF_DROP_WINDOW_MS) return;
  if (cap.dropped) logEvent(cap.event, { global_limited: cap.dropped, since: new Date(cap.since).toISOString() });
  cap.dropped = 0;
  cap.since = now;
}

// One /perf report, validated field by field. Every value is client-supplied on
// an unauthenticated endpoint, so numbers must be finite and are clamped,
// strings are whitelisted or pattern-checked and truncated, booleans count only
// as literal `true`, and unknown fields are dropped. Returns null (log nothing)
// for anything without a usable total_ms.
const PERF_MAX_BODY = 2048; // a real report is ~300 bytes
const BEACON_MAX_BODY = 4096; // /pageview: a few short fields
// The client posts the whole error stack (we keep 1200 chars of it). Firefox
// and Safari stacks can run to several KB, so leave room or the report is lost.
const CLIENTLOG_MAX_BODY = 16384;
const PERF_MAX_MS = 10 * 60 * 1000;
const PERF_MAX_BYTES = 50_000_000;
const PERF_ERR_CLASSES = new Set(['timeout', 'http', 'network', 'render']);
const PERF_NET_TYPES = new Set(['slow-2g', '2g', '3g', '4g']);
function perfInt(v, max) {
  return (typeof v === 'number' && Number.isFinite(v)) ? Math.min(max, Math.max(0, Math.round(v))) : null;
}
function sanitizeArticleLoad(d) {
  if (!d || typeof d !== 'object') return null;
  const total = perfInt(d.total_ms, PERF_MAX_MS);
  if (total === null) return null;
  const title = typeof d.title === 'string' ? d.title.slice(0, 120) : '';
  const out = {
    ok: d.ok === true,
    total_ms: total,
    fetch_ms: perfInt(d.fetch_ms, PERF_MAX_MS),
    render_ms: perfInt(d.render_ms, PERF_MAX_MS),
    bytes: perfInt(d.bytes, PERF_MAX_BYTES),
    title: isValidArticle(title) ? title : null,
    lang: (typeof d.lang === 'string' && Object.hasOwn(WIKI_HOSTS, d.lang)) ? d.lang : null,
    first: d.first === true,
    net: PERF_NET_TYPES.has(d.net) ? d.net : null,
    mobile: d.mobile === true,
    sid: (typeof d.sid === 'string' && /^[0-9a-f]{8,16}$/.test(d.sid)) ? d.sid : null,
    n: perfInt(d.n, 1_000_000), // the session's report number: a gap is a lost report
  };
  if (!out.ok) {
    out.err = PERF_ERR_CLASSES.has(d.err) ? d.err : 'other';
    out.status = (Number.isInteger(d.status) && d.status >= 100 && d.status <= 599) ? d.status : null;
  }
  return out;
}

// Server-side GA4 Measurement Protocol — fires for EVERYONE, including users
// whose ad blocker kills the client gtag, so GA4 stops undercounting. clientId
// MUST be stable per browser (GA's own client id when we have it, else the
// persistent vid); a fresh id per call would re-fragment the very users we're
// recovering. engagement_time_msec is REQUIRED or GA4 won't count the event
// toward Users; delivery:'server' lets reports separate these from client hits.
// Fire-and-forget: not awaited, never throws into the request path.
function sendGA4({ clientId, name, params = {} }) {
  if (!GA_ENABLED || !clientId) return;
  try {
    const url = `https://www.google-analytics.com/mp/collect?measurement_id=${encodeURIComponent(GA_MEASUREMENT_ID)}&api_secret=${encodeURIComponent(GA_API_SECRET)}`;
    const body = JSON.stringify({
      client_id: clientId,
      events: [{ name, params: { engagement_time_msec: 100, delivery: 'server', ...params } }],
    });
    // global fetch (Node 18+; this app requires >=20). Intentionally not awaited.
    // Timed out: a hung GA endpoint otherwise holds each socket for minutes.
    fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(5000) })
      .catch((e) => logEvent('analytics_ga4_failed', { name, message: e && e.message }));
  } catch (e) {
    logEvent('analytics_ga4_failed', { name, message: e && e.message });
  }
}

// English-only. The zh.wikipedia mode was removed in Oct 2026: 95 of ~68k
// games, and 51 of its 52 players also played English. The lang plumbing
// stays (wiki helpers, cache keys, rooms and the events.lang column all
// carry a lang), but normalizeLang resolves every value to 'en'.
const WIKI_HOSTS = {
  en: 'en.wikipedia.org',
};
const DEFAULT_LANG = 'en';
// Per Wikimedia's User-Agent policy (https://meta.wikimedia.org/wiki/
// User-Agent_policy): include a contact URL or email so they can reach us
// before applying stricter rate limits to anonymous traffic. Hoisted here
// so all wiki-touching helpers (pageviews, top-articles, query API) share
// the same identifier. The contact email comes from WIKI_CONTACT_EMAIL (set
// on Railway and as a GitHub Actions variable), not from this file; without
// it the URL alone is the contact, which the policy also accepts.
// Only a plain ASCII address is used: the value goes into an HTTP header, and
// one character Node refuses there (non-ASCII, a control character) would
// make every Wikipedia request throw.
const WIKI_CONTACT_EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test((process.env.WIKI_CONTACT_EMAIL || '').trim())
  ? process.env.WIKI_CONTACT_EMAIL.trim() : '';
const WIKI_USER_AGENT = `WikiSpeedrun/1.0 (https://wikispeedrun.io${WIKI_CONTACT_EMAIL ? `; mailto:${WIKI_CONTACT_EMAIL}` : ''})`;
// Hard ceiling for any single outbound Wikipedia/Wikimedia request. Node's
// https.get has no default timeout and 'error' does NOT fire on a socket that
// connects then stalls, so without this a stalled upstream would hang the
// awaiting request (and the user-facing navigate) forever. Generous enough to
// cover paginated link fetches on huge articles; only a true stall trips it.
const WIKI_REQUEST_TIMEOUT_MS = 8000;

// ─── Pre-compressed static assets ───
// index.html is ~265KB inlined HTML+CSS+JS. We compute gzip + brotli + ETag
// once at startup so every request just pulls from a Buffer instead of
// re-reading + re-compressing. Saves ~5x bytes on the wire and keeps the
// hot path off disk. Re-run when index.html changes (server restart).
const INDEX_HTML_PATH = path.join(__dirname, 'index.html');

// SEO page routes: each serves the same app but with its own <title>, meta
// description, and canonical URL swapped in at boot. Purpose: give Google
// distinct, indexable URLs per game mode — the prerequisite for sitelinks
// under the main search result (single-URL SPAs never get them). The client
// reads location.pathname on boot and opens the matching screen, so these
// deep-link for users too. Copy is tuned per intent; every description
// ends with the "No signup · no ads" hook.
// Apostrophes are typographic (’, U+2019), never ASCII ': Google's snippet
// pipeline escaped the plain one and showed "today&#39;s" literally in results.
// BASE_DESC must stay byte-identical to index.html's meta copy (split/join below).
// The home <title> (the browser tab, and Google's headline) starts with
// "Wikipedia Speedrun Game": the search with the most impressions and one of
// the lowest click rates (83K, 0.9%, Sep-Nov 2026). The brand comes last;
// BASE_TITLE is the og:/twitter: share title. Each route swaps its own title
// into all three.
const HOME_TITLE = 'Wikipedia Speedrun Game: Play Free Online | WikiSpeedrun';
const BASE_TITLE = 'WikiSpeedrun — Free Multiplayer Wikipedia Racing Game';
const BASE_DESC = "Start on one Wikipedia article and reach another using only the links. Race friends live, play solo, or try today’s Daily Challenge. No signup, no ads.";
const PAGE_ROUTES = {
  '/': null, // base document, no rewrites
  '/daily-challenge': {
    title: 'Daily Wikipedia Challenge — WikiSpeedrun',
    desc: "One new Wikipedia race every day — same start and goal for everyone. Keep your streak alive and climb today’s leaderboard. No signup · no downloads · no ads.",
  },
  '/multiplayer': {
    title: 'Multiplayer Wikipedia Race — WikiSpeedrun',
    desc: 'Create a room, share the code, and race friends live from one Wikipedia article to another. No signup · no downloads · no ads.',
  },
  '/singleplayer': {
    title: 'Singleplayer Wikipedia Speedrun — WikiSpeedrun',
    desc: 'Practice Wikipedia speedrunning solo — classic races, Tri mode, or Marathon against the clock. No signup · no downloads · no ads.',
  },
  // Landing pages for the head search terms ("wikipedia game", "wiki race"),
  // where the site didn't rank. Each opens the normal home screen, but with
  // its own title, description and visible tagline so it isn't a duplicate
  // of / in Google's eyes.
  '/wikipedia-game': {
    title: 'The Wikipedia Game — Race Between Articles | WikiSpeedrun',
    desc: 'Play the Wikipedia game free in your browser: start on one article and reach another using only the links. Daily challenge, solo, or live with friends. No signup · no downloads · no ads.',
    tagline: 'The Wikipedia game: race article to article',
  },
  '/wiki-race': {
    title: 'Wiki Race — Race Friends Across Wikipedia | WikiSpeedrun',
    desc: 'Wikiracing with friends: share a room code and race live from one Wikipedia article to another. First to the target wins. No signup · no downloads · no ads.',
    tagline: 'Wiki race: first to the target article wins',
  },
};
// The home screen's visible tagline; routes with a `tagline` swap it.
// Must stay byte-identical to the <p class="logo-sub"> text in index.html.
const BASE_TAGLINE = 'Navigate Wikipedia | Race to destination';

// pathname -> { raw, gz, br, etag } built once at boot.
const pageVariants = new Map();
// Length of each line of the served page, the longest among the routes.
const pageLineLengths = [];
// Which index.html this is, written into the served page where it says
// __BUILD_ID__. Error reports send it back.
let pageBuildId = '';
let indexHtmlRaw, indexHtmlGz, indexHtmlBr, indexHtmlEtag;

function buildPageVariant(html) {
  const raw = Buffer.from(html);
  return {
    raw,
    gz: zlib.gzipSync(raw, { level: 9 }),
    // Brotli is typically 15-25% smaller than gzip for HTML. Max quality is
    // fine — boot-time only (4 variants ≈ a few seconds, amortized forever).
    br: zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }),
    etag: '"' + crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16) + '"',
  };
}

function loadIndexHtml() {
  const source = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  pageBuildId = crypto.createHash('sha1').update(source).digest('hex').slice(0, 8);
  const base = source.split('__BUILD_ID__').join(pageBuildId);
  for (const [route, meta] of Object.entries(PAGE_ROUTES)) {
    let html = base;
    if (meta) {
      // The share title and description appear verbatim in their og/twitter
      // tags, and <title> holds HOME_TITLE — replaceAll keeps every copy in
      // sync. The canonical/og:url/JSON-LD URL all end with `.io/"`, so one
      // pattern rewrites them to the route URL (og:image's .png URL doesn't
      // match the pattern and stays intact).
      html = html
        .split(`<title>${HOME_TITLE}</title>`).join(`<title>${meta.title}</title>`)
        .split(BASE_TITLE).join(meta.title)
        .split(BASE_DESC).join(meta.desc)
        .split('https://wikispeedrun.io/"').join(`https://wikispeedrun.io${route}"`);
      if (meta.tagline) {
        const from = `<p class="logo-sub">${BASE_TAGLINE}</p>`;
        if (!html.includes(from)) throw new Error('BASE_TAGLINE no longer matches index.html');
        html = html.split(from).join(`<p class="logo-sub">${meta.tagline}</p>`);
      }
    }
    pageVariants.set(route, buildPageVariant(html));
    html.split(/\r\n|\r|\n/).forEach((line, i) => {
      pageLineLengths[i] = Math.max(pageLineLengths[i] || 0, line.length);
    });
  }
  // Legacy aliases — /health and older code paths reference these directly.
  const baseVariant = pageVariants.get('/');
  indexHtmlRaw = baseVariant.raw;
  indexHtmlGz = baseVariant.gz;
  indexHtmlBr = baseVariant.br;
  indexHtmlEtag = baseVariant.etag;
}
loadIndexHtml();
// Sitemap lastmod = the day this deploy booted, not "today" on every request.
const SITEMAP_LASTMOD = new Date().toISOString().slice(0, 10);

// DOMPurify is the sanitizer guarding all Wikipedia-HTML injection. It's served
// from our own origin (vendored at build time) rather than a CDN: a CDN is a
// supply-chain + availability risk (jsDelivr in particular is blocked on some
// networks), and a missing sanitizer used to fall back to injecting raw HTML.
const PURIFY_PATH = path.join(__dirname, 'purify.min.js');
let purifyRaw, purifyGz, purifyEtag;
function loadPurify() {
  purifyRaw = fs.readFileSync(PURIFY_PATH);
  purifyGz = zlib.gzipSync(purifyRaw, { level: 9 });
  purifyEtag = '"' + crypto.createHash('sha1').update(purifyRaw).digest('hex').slice(0, 16) + '"';
}
loadPurify();
// Every client-supplied lang resolves to 'en'. Kept as the single funnel for
// that value because tabs opened before the zh mode was removed still send
// lang=zh with create_room, start_single, random_word and /validate-dest.
// They get an English game, and room_created / room_joined / game_start keep
// echoing lang:'en', which is what switches those old clients to en.wikipedia.
// If a language ever comes back, test Object.hasOwn(WIKI_HOSTS, lang): the old
// WIKI_HOSTS[lang] check let inherited keys like 'constructor' through.
function normalizeLang() {
  return DEFAULT_LANG;
}

// Max length for a Wikipedia article title. The API docs cap at 255 bytes;
// anything longer is definitely malicious/garbage.
const MAX_ARTICLE_LEN = 255;

// Validate a user-supplied article name. Wikipedia allows almost any Unicode,
// so we can't whitelist characters — but we can bound length and reject
// control chars / pipes / brackets that break wiki-syntax and API params.
function isValidArticle(s) {
  if (typeof s !== 'string') return false;
  if (s.length === 0 || s.length > MAX_ARTICLE_LEN) return false;
  // Reject control chars and separators that would break API URL params
  if (/[\x00-\x1f\x7f|#<>\[\]{}]/.test(s)) return false;
  // Reject Wikipedia namespace prefixes — these point at chrome (Special:Random,
  // User:foo, File:bar, Wikipedia:Sandbox, Talk:X, etc.) not real articles, and
  // would let a host trick the link/distance crawler into fanning out across
  // namespaces. Article-namespace titles never contain a colon followed by an
  // uppercase letter at position < ~20 (real articles like "Pat:_The_Story" do,
  // but never with a known namespace prefix; we only block the namespace forms).
  if (/^(Special|Wikipedia|WP|User|File|Image|Help|Talk|Template|Category|Portal|Project|Module|Draft|MediaWiki|TimedText|Book)(?:_talk)?:/i.test(s)) return false;
  return true;
}

// Validate and normalize a client-supplied viewRange. Without this, a crafted
// client could pass [NaN, Infinity] (always matches) or [100, 10] (never
// matches → silent full-pool fallback). Returns null if invalid so callers
// fall back to the intended default.
const VIEW_RANGE_MAX = 1e9;
function parseViewRange(raw) {
  if (!Array.isArray(raw) || raw.length !== 2) return null;
  const a = Number(raw[0]), b = Number(raw[1]);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  if (a < 0 || b < 0 || a > b || b > VIEW_RANGE_MAX) return null;
  return [a, b];
}

function generateRoomCode() {
  // 16^5 codes. A collision used to overwrite a live room (its marathon timer
  // then sent game_over to the new room), so draw again while the code is taken.
  for (let i = 0; i < 20; i++) {
    const code = crypto.randomBytes(3).toString('hex').toUpperCase().slice(0, 5);
    if (!rooms.has(code)) return code;
  }
  return crypto.randomBytes(3).toString('hex').toUpperCase().slice(0, 5);
}

function generatePlayerId() {
  return crypto.randomBytes(8).toString('hex');
}

// ─── Random article fetching from Wikipedia ───

// Quick title-based filter (no API call needed)
function isBadTitle(title) {
  const lower = title.toLowerCase().replace(/_/g, ' ');
  // Lists, indexes, outlines, drafts
  if (/^(list of|lists of|index of|outline of|draft:|wikipedia:|template:|category:|portal:|module:|wikipedia)/.test(lower)) return true;
  if (lower === 'wikipedia') return true;
  // Year chronicles ("Deaths in 2026", "2026 in film") are lists too, and
  // the monthly top lists are full of them.
  if (/^(deaths in \d{4}|\d{4} in )/.test(lower)) return true;
  // Disambiguation and parenthetical qualifiers — these are hard to reach via links
  // e.g. "Mario Bros. (Game & Watch)", "Paris (Texas)", "Mercury (planet)"
  if (lower.includes('(')) return true;
  // Chemical formulas like C11H15NO2, C2H6O, etc.
  if (/^c\d+h\d+/i.test(title)) return true;
  // Pure numbers or dates like "1945" or "1800s"
  if (/^\d{3,4}(s)?$/.test(title)) return true;
  if (/^\d+(st|nd|rd|th)_century/.test(lower)) return true;
  // Very short titles (1-2 chars) — usually abbreviations
  if (title.replace(/_/g, '').length <= 2) return true;
  // Titles longer than 3 words — tend to be obscure or overly specific
  if (lower.split(/\s+/).length > 3) return true;
  // ISO codes, technical strings with mostly digits/special chars
  if (/^[A-Z]{1,3}-?\d+/.test(title)) return true;
  // Non-English titles — contain accented/non-ASCII characters
  if (/[^\x00-\x7F]/.test(title)) return true;
  // Titles with periods (F.C., U.S., etc.) — often obscure sports/orgs
  if (title.includes('.')) return true;
  return false;
}

// Validate articles via API: check they're real content pages (not disambig/stubs)
// Biographies get a stricter threshold — only very famous people are fun to play with
// opts: minBioLength (bytes a biography needs to count as a real article) and
// bioRatio (biographies kept per other article; null = no cap). The defaults
// suit random play; the pool generator loosens the length and drops the cap,
// since the popular lists are mostly people: with the cap a batch of twenty
// celebrities and no other article came back as one title.
async function validateArticles(titles, lang = DEFAULT_LANG, opts = {}) {
  const minBioLength = opts.minBioLength ?? 100000;
  const bioRatio = opts.bioRatio === undefined ? 0.5 : opts.bioRatio;
  if (titles.length === 0) return [];
  try {
    const params = {
      action: 'query',
      titles: titles.join('|'),
      prop: 'pageprops|info|categories',
      ppprop: 'disambiguation',
      inprop: 'length',
      cllimit: '50',
    };
    const data = await wikiAPI(params, lang);
    const pages = data.query?.pages || {};
    const good = [];
    for (const page of Object.values(pages)) {
      if (!page || page.missing !== undefined) continue;
      // Skip disambiguation pages
      if (page.pageprops && 'disambiguation' in page.pageprops) continue;

      // Detect biographies — check categories AND title pattern
      const cats = (page.categories || []).map(c => c.title.toLowerCase());
      const isBioByCat = cats.some(c =>
        c.includes('living people') ||
        c.includes('possibly living people') ||
        /\d{1,4} births/.test(c) ||
        /\d{1,4} deaths/.test(c) ||
        c.includes('biography') ||
        c.includes('actresses') ||
        c.includes('actors') ||
        c.includes('politicians') ||
        c.includes('singers') ||
        c.includes('footballers') ||
        c.includes('musicians')
      );
      // Title heuristic: "Firstname Lastname" pattern (2-3 capitalized words, no other stuff)
      const titleClean = page.title.replace(/_/g, ' ');
      const isBioByTitle = /^[A-Z][a-z]+ [A-Z][a-z]+( [A-Z][a-z]+)?$/.test(titleClean);

      const isBio = isBioByCat || isBioByTitle;

      if (isBio) {
        // Biographies need 100KB+ — only the most famous people (Obama, etc.)
        if (page.length && page.length < minBioLength) continue;
        good.push({ title: page.title.replace(/ /g, '_'), isBio: true });
      } else {
        // Normal articles: skip stubs under 5KB
        if (page.length && page.length < 5000) continue;
        good.push({ title: page.title.replace(/ /g, '_'), isBio: false });
      }
    }
    // Prefer non-bio articles — only allow ~1 in 3 to be a biography
    const nonBios = good.filter(g => !g.isBio).map(g => g.title);
    const bios = good.filter(g => g.isBio).map(g => g.title);
    // Shuffle bios so selection is random
    bios.sort(() => Math.random() - 0.5);
    const maxBios = bioRatio === null ? bios.length : Math.max(1, Math.floor(nonBios.length * bioRatio));
    return [...nonBios, ...bios.slice(0, maxBios)];
  } catch (e) {
    console.error('Error validating articles:', e.message);
    return titles; // on error, return unfiltered
  }
}

// ─── Page views & difficulty filtering ───

// Fetch individual article view counts (for mid-range filtering)
// Run an async fn over items with bounded concurrency, preserving input order.
// Used for direct-to-Wikimedia REST fan-outs (pageviews) that bypass the action-
// API slot limiter, so they don't burst the shared per-IP 429 budget all at once.
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}

function getPageViews(titles, lang = DEFAULT_LANG) {
  const today = new Date();
  const endDate = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`;
  const start = new Date(today);
  start.setDate(start.getDate() - 30);
  const startDate = `${start.getFullYear()}${String(start.getMonth() + 1).padStart(2, '0')}${String(start.getDate()).padStart(2, '0')}`;

  const project = `${lang}.wikipedia`;
  const fetchOne = (title) => {
    const encodedTitle = encodeURIComponent(title.replace(/ /g, '_'));
    const apiUrl = `https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/${project}/all-access/all-agents/${encodedTitle}/daily/${startDate}/${endDate}`;
    return new Promise((resolve) => {
      const req = https.get(apiUrl, { headers: { 'User-Agent': WIKI_USER_AGENT } }, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            const total = (json.items || []).reduce((sum, d) => sum + (d.views || 0), 0);
            resolve({ title, views: total });
          } catch (e) { resolve({ title, views: 0 }); }
        });
      });
      req.on('error', () => resolve({ title, views: 0 }));
      req.setTimeout(WIKI_REQUEST_TIMEOUT_MS, () => req.destroy(new Error('pageviews timeout')));
    });
  };
  // This hits the Wikimedia REST host directly, outside the action-API slot
  // limiter. Firing all ~20 titles at once is an uncounted burst against the
  // same per-IP 429 budget, so cap concurrency to ~4 in flight.
  return mapLimit(titles, 4, fetchOne);
}

// Fetch top viewed articles from Wikimedia (for easy/popular range)
// Returns array of { title, views } sorted by views desc. Cached per-language.
const topArticlesCache = new Map(); // lang -> { data, time }
const TOP_CACHE_TTL = 1000 * 60 * 60; // 1 hour

async function getTopViewedArticles(lang = DEFAULT_LANG) {
  // Return cache if fresh
  const cached = topArticlesCache.get(lang);
  if (cached && (Date.now() - cached.time < TOP_CACHE_TTL)) {
    return cached.data;
  }

  try {
    // Try multiple days back — yesterday's data may not be available yet
    let articles = [];
    const project = `${lang}.wikipedia`;
    for (let daysBack = 1; daysBack <= 3; daysBack++) {
      const date = new Date();
      date.setDate(date.getDate() - daysBack);
      const y = date.getFullYear();
      const m = String(date.getMonth() + 1).padStart(2, '0');
      const d = String(date.getDate()).padStart(2, '0');

      const apiUrl = `https://wikimedia.org/api/rest_v1/metrics/pageviews/top/${project}/all-access/${y}/${m}/${d}`;

      try {
        const result = await new Promise((resolve, reject) => {
          const req = https.get(apiUrl, { headers: { 'User-Agent': WIKI_USER_AGENT } }, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
              try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
            });
          });
          req.on('error', reject);
          req.setTimeout(WIKI_REQUEST_TIMEOUT_MS, () => req.destroy(new Error('top-articles timeout')));
        });

        const dayArticles = (result.items?.[0]?.articles || []);
        if (dayArticles.length > 0) {
          articles = dayArticles;
          console.log(`[top-articles] Got data for ${y}-${m}-${d} (${dayArticles.length} articles)`);
          break;
        }
      } catch (e) {
        console.log(`[top-articles] No data for ${y}-${m}-${d}, trying older...`);
      }
    }

    const filtered = articles
      .filter(a => {
        const t = a.article;
        if (t === 'Main_Page' || t === 'Special:Search' || t.startsWith('Special:')) return false;
        if (t.startsWith('Wikipedia:') || t.startsWith('Portal:') || t.startsWith('Help:')) return false;
        if (isBadTitle(t)) return false;
        return true;
      })
      .filter(a => a.views >= 1000)
      .map(a => ({ title: a.article, views: a.views * 30 }));

    topArticlesCache.set(lang, { data: filtered, time: Date.now() });
    console.log(`[top-articles:${lang}] Cached ${filtered.length} popular articles (1K+ daily views)`);
    return filtered;
  } catch (e) {
    console.error('Error fetching top articles:', e.message);
    return (topArticlesCache.get(lang)?.data) || [];
  }
}

// Pick random articles from the top-viewed pool within a view range
async function pickFromTopArticles(count, viewRange, lang = DEFAULT_LANG) {
  const top = await getTopViewedArticles(lang);
  if (top.length === 0) return [];

  // Filter to view range
  let pool = top;
  if (viewRange) {
    pool = top.filter(a => a.views >= viewRange[0] && a.views <= viewRange[1]);
  }
  if (pool.length < count) pool = top; // fallback to all top if range too narrow

  // Shuffle and pick extra candidates (validation may reject some)
  const shuffled = pool.slice().sort(() => Math.random() - 0.5);
  const picked = shuffled.slice(0, Math.min(count * 5, shuffled.length)).map(a => a.title);

  // Validate (filter disambig/stubs) — try multiple rounds if needed
  const validated = await validateArticles(picked, lang);
  if (validated.length >= count) return validated.slice(0, count);

  // If first batch wasn't enough, try more from the pool
  const remaining = shuffled.slice(count * 5, count * 10).map(a => a.title);
  if (remaining.length > 0) {
    const extra = await validateArticles(remaining, lang);
    validated.push(...extra);
  }
  return validated.slice(0, count);
}

// Main article fetcher — uses different strategies based on view range
async function getGoodRandomArticles(count, viewRange, lang = DEFAULT_LANG) {
  const needed = count;

  // If no filter, use plain random
  if (!viewRange) {
    return await fetchRandomArticles(needed, lang);
  }

  const [minViews, maxViews] = viewRange;

  // High views (easy/mid): pull from top-viewed articles
  // Threshold: if min views > 5K, use the top-viewed pool
  if (minViews >= 5000) {
    const fromTop = await pickFromTopArticles(needed, viewRange, lang);
    if (fromTop.length >= needed) return fromTop;
    // Fallback: try random with filtering
  }

  // Mid or low range: use random articles + filter by views
  const good = [];
  let attempts = 0;
  const maxAttempts = 8;

  while (good.length < needed && attempts < maxAttempts) {
    attempts++;
    try {
      const params = {
        action: 'query',
        list: 'random',
        rnnamespace: '0',
        rnlimit: '20',
      };
      const data = await wikiAPI(params, lang);
      const batch = (data.query?.random || [])
        .map(r => r.title.replace(/ /g, '_'))
        .filter(t => !isBadTitle(t));

      if (batch.length === 0) continue;
      const validated = await validateArticles(batch, lang);
      if (validated.length === 0) continue;

      const viewData = await getPageViews(validated, lang);
      for (const { title, views } of viewData) {
        if (good.length >= needed) break;
        const norm = normalizeArticle(title);
        if (views >= minViews && views <= maxViews && !good.some(g => normalizeArticle(g) === norm)) {
          good.push(title);
        }
      }
    } catch (e) {
      console.error('Error fetching random articles:', e.message);
    }
  }

  // If we still don't have enough, supplement from top articles (never use unfiltered random)
  if (good.length < needed) {
    const extra = await pickFromTopArticles(needed - good.length, null, lang);
    good.push(...extra);
  }

  return good.slice(0, needed);
}

// Plain random articles (no view filtering) — extracted from old logic
async function fetchRandomArticles(count, lang = DEFAULT_LANG) {
  const good = [];
  let attempts = 0;
  while (good.length < count && attempts < 4) {
    attempts++;
    try {
      const params = {
        action: 'query',
        list: 'random',
        rnnamespace: '0',
        rnlimit: String(Math.min(20, count * 5)),
      };
      const data = await wikiAPI(params, lang);
      const batch = (data.query?.random || [])
        .map(r => r.title.replace(/ /g, '_'))
        .filter(t => !isBadTitle(t));
      if (batch.length === 0) continue;
      const validated = await validateArticles(batch, lang);
      for (const a of validated) {
        if (good.length < count && !good.some(g => normalizeArticle(g) === normalizeArticle(a))) good.push(a);
      }
    } catch (e) {
      console.error('Error fetching random articles:', e.message);
    }
  }
  return good;
}

// ─── Puzzle pool ───
// Pre-generated pairs/triples per language. At game start we try the pool
// first — this avoids 5+ Wikipedia queries per new game and shields us from
// rate limiting. See scripts/generatePool.js.
const puzzlePools = {}; // { [lang]: { pairs: [], triples: [], hubs: Set<string> } }

// "Hubs" are titles that appear in ≥2 pool entries (pairs or triples).
// Rationale: the pool validates PAIRS (X→Y is solvable), not individual titles.
// The `?` button picks two titles independently, so the resulting combo was
// never validated. Filtering to hubs (well-connected articles like
// United_States, Donald_Trump) means any two independent picks are very
// likely to produce a solvable pair. Obscure single-appearance terminals
// (Jesse_Itzler, Orville_Peck) get excluded — they're valid as the destination
// of ONE specific validated pair, but dead-end for any random origin.
const HUB_MIN_APPEARANCES = 2;

function computeHubs(pool) {
  const count = new Map();
  const bump = t => count.set(t, (count.get(t) || 0) + 1);
  for (const p of (pool.pairs || []))   { bump(p.origin); bump(p.destination); }
  for (const t of (pool.triples || [])) { for (const title of t.targets) bump(title); }
  const hubs = new Set();
  for (const [title, n] of count) { if (n >= HUB_MIN_APPEARANCES) hubs.add(title); }
  return hubs;
}

function loadPuzzlePools() {
  for (const lang of Object.keys(WIKI_HOSTS)) {
    const p = path.join(__dirname, 'data', `puzzlePool.${lang}.json`);
    try {
      if (fs.existsSync(p)) {
        const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
        const pool = {
          pairs: Array.isArray(raw.pairs) ? raw.pairs : [],
          triples: Array.isArray(raw.triples) ? raw.triples : [],
        };
        pool.hubs = computeHubs(pool);
        puzzlePools[lang] = pool;
        console.log(`[pool:${lang}] loaded ${pool.pairs.length} pairs + ${pool.triples.length} triples (${pool.hubs.size} hubs for ? button)`);
      } else {
        puzzlePools[lang] = { pairs: [], triples: [], hubs: new Set() };
        console.log(`[pool:${lang}] no pool file found — will use live generation`);
      }
    } catch (e) {
      console.error(`[pool:${lang}] failed to load:`, e.message);
      puzzlePools[lang] = { pairs: [], triples: [], hubs: new Set() };
    }
  }
}
loadPuzzlePools();

// ─── Daily Challenge ───
// Same puzzle for everyone today, derived deterministically from the date.
// Resets at midnight UTC. Picking from the validated en pool means we know
// the puzzle is solvable + has known difficulty characteristics.
//
// Why UTC rather than per-user local: the social mechanic (sharing,
// "I beat #17 in 4 steps") only works if everyone today sees the same
// puzzle. UTC is the simplest agreed-upon "today".
const DAILY_LAUNCH_DATE = '2026-05-12'; // Daily Challenge feature launch — today = #1
const DAILY_LAUNCH_MS = Date.parse(DAILY_LAUNCH_DATE + 'T00:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;

function utcDateStr(d = new Date()) {
  return d.toISOString().slice(0, 10);
}

// ─── Daily Leaderboard ───
// Real results, keyed by date. Each entry: { anonId, name, country, won, steps,
// timeMs, closestHops, path, ts }. Kept in memory for reads and written
// through to Postgres (daily_results) so a deploy or restart doesn't wipe the
// day's board; boot reloads the retention window. Without DATABASE_URL it is
// memory-only. Only real results are served, the best LEADERBOARD_MAX_ROWS.
const dailyLeaderboards = new Map(); // "YYYY-MM-DD" -> Array<entry>
const MAX_LEADERBOARD_RETENTION_DAYS = 14;
const MAX_NAME_LEN = 20;
// Every name a client sends goes through cleanPlayerName (nameFilter.js).
// A player's id is the only proof that a daily row is theirs. Ids without the
// v2- prefix were public on /daily/leaderboard until Nov 2026: whoever copied
// one could rename that player's row or take their slot, so they count for
// nothing now. The page makes the new ones (getOrCreateAnonId).
const ANON_ID_RE = /^v2-[0-9a-f]{32}$/;
const validAnonId = id => (typeof id === 'string' && ANON_ID_RE.test(id) ? id : null);
const LEADERBOARD_MAX_ROWS = 25;

// ─── Country / flag detection ───
// Source order:
//   1. Edge-proxy header (Cloudflare / Vercel / Railway-set) — free, fast
//   2. ipapi.co lookup with in-memory cache — falls back when no header
// Returns ISO-3166-1 alpha-2 (e.g. "US") or null. Client renders to a flag
// emoji via two regional-indicator code points.
const ipCountryCache = new Map(); // ip -> "US" / null
const COUNTRY_LOOKUP_TIMEOUT_MS = 1500;

function countryFromHeaders(req) {
  const h = req.headers;
  const code = (h['cf-ipcountry'] || h['x-vercel-ip-country'] || h['x-country-code'] || '').toString().toUpperCase();
  return /^[A-Z]{2}$/.test(code) ? code : null;
}

// Addresses that can be a visitor's. Private, loopback, link-local, CGNAT and
// ULA can only be a proxy in front of us: keyed on one of those, every player
// would share one per-IP budget. For IPv6 only global unicast counts.
const NON_PUBLIC_V4 = new net.BlockList();
for (const [addr, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3]]) {
  NON_PUBLIC_V4.addSubnet(addr, bits, 'ipv4');
}
const PUBLIC_V6 = new net.BlockList();
PUBLIC_V6.addSubnet('2000::', 3, 'ipv6');

// The eight groups of a valid IPv6 address, as numbers.
function ipv6Groups(ip) {
  // URL gives the canonical text: lower-case hex, no dotted tail, one '::'.
  const [head, tail] = new URL(`http://[${ip.split('%')[0]}]`).hostname.slice(1, -1).split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const gap = tail === undefined ? [] : Array(8 - h.length - t.length).fill('0');
  return [...h, ...gap, ...t].map(g => parseInt(g, 16));
}

function publicIp(value) {
  let ip = String(value || '').trim();
  const family = net.isIP(ip);
  if (!family) return null;
  if (family === 6) {
    const g = ipv6Groups(ip);
    if (!(g.slice(0, 5).every(x => x === 0) && g[5] === 0xffff)) {
      return PUBLIC_V6.check(ip.split('%')[0], 'ipv6') ? ip : null;
    }
    ip = `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`; // ::ffff:1.2.3.4
  }
  return NON_PUBLIC_V4.check(ip, 'ipv4') ? null : ip;
}

// The visitor's address, or null when we can't tell. Railway sets X-Real-IP,
// and only that counts: the socket's peer may be a proxy shared by many
// players. X-Forwarded-For is not read at all: a client can write what it likes there.
// Null means every per-IP limit is skipped (the global caps still apply).
let clientIpUnknownLogged = false;
function clientIpFromReq(req) {
  const ip = publicIp(req.headers['x-real-ip']);
  if (!ip && !clientIpUnknownLogged && process.env.RAILWAY_ENVIRONMENT) {
    clientIpUnknownLogged = true;
    logEvent('client_ip_unknown', {});
  }
  return ip;
}

// What the per-IP limits count by. IPv6: the /64, since one host usually has a
// whole /64 of addresses to pick from.
function ipLimitKey(req) {
  const ip = clientIpFromReq(req);
  if (!ip || net.isIP(ip) === 4) return ip;
  return ipv6Groups(ip).slice(0, 4).map(g => g.toString(16)).join(':') + '::/64';
}

async function lookupCountryByIp(ip) {
  if (!ip) return null;
  if (ipCountryCache.has(ip)) return ipCountryCache.get(ip);
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), COUNTRY_LOOKUP_TIMEOUT_MS);
    const r = await fetch(`https://ipapi.co/${encodeURIComponent(ip)}/country/`, {
      signal: ctrl.signal,
      headers: { 'User-Agent': WIKI_USER_AGENT },
    });
    clearTimeout(t);
    if (!r.ok) throw new Error('lookup failed');
    const code = (await r.text()).trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(code)) {
      ipCountryCache.set(ip, code);
      return code;
    }
  } catch (_) { /* swallow — country is non-critical */ }
  ipCountryCache.set(ip, null);
  return null;
}

async function getCountryForReq(req) {
  const fromHeader = countryFromHeaders(req);
  if (fromHeader) return fromHeader;
  return await lookupCountryByIp(clientIpFromReq(req));
}

// Dates whose daily links are already fetched, one mark for each half, and
// dates with a fetch running.
const dailyHop1Warmed = new Set();
const dailyOriginWarmed = new Set();
const dailyWarmInFlight = new Set();

// Fetch today's origin links and destination backlinks into the shared link
// caches before anyone starts, so the first daily game doesn't wait for them.
function warmDailyLinkCaches(daily) {
  if (!daily) return;
  // Fire-and-forget, once per (date, server-process). Called from every /daily
  // fetch (the home-screen preview) and every daily start, so without this guard
  // each page load re-ran the warm — Oct 2026, a reload loop drove it 5k+×/day.
  // A failed fetch leaves its half unmarked, so a later call retries just that.
  if (dailyHop1Warmed.has(daily.date) && dailyOriginWarmed.has(daily.date)) return;
  if (dailyWarmInFlight.has(daily.date)) return;
  dailyWarmInFlight.add(daily.date);
  // Only the destination's direct backlinks are needed — not the full
  // cacheDestination pipeline with its hop2 fetches. Same 2000 limit as
  // cacheDestination, so the game's own hop1 build reuses this fetch (a
  // smaller one would be fetched again; see backlinksCover).
  const hop1 = dailyHop1Warmed.has(daily.date) ? null
    : getBacklinks(daily.destination, 2000, 'en')
      .then(links => { if (links?.size) dailyHop1Warmed.add(daily.date); }).catch(() => {});
  const originLinks = dailyOriginWarmed.has(daily.date) ? null
    : getPageLinks(daily.origin, 'en')
      .then(links => { if (links?.size) dailyOriginWarmed.add(daily.date); }).catch(() => {});
  Promise.all([hop1, originLinks]).finally(() => dailyWarmInFlight.delete(daily.date));
}

function pruneOldLeaderboards() {
  // Drop boards older than retention window so the Map doesn't grow forever.
  // Cheap to call — runs O(dates). Also prunes the warmed-date marks and
  // the daily challenge cache to the same window so they don't drift.
  const cutoffMs = Date.now() - MAX_LEADERBOARD_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const cutoffDate = utcDateStr(new Date(cutoffMs));
  for (const date of dailyLeaderboards.keys()) {
    if (date < cutoffDate) dailyLeaderboards.delete(date);
  }
  for (const marks of [dailyHop1Warmed, dailyOriginWarmed]) {
    for (const date of marks) if (date < cutoffDate) marks.delete(date);
  }
  for (const date of dailyChallengeCache.keys()) {
    if (date < cutoffDate) dailyChallengeCache.delete(date);
  }
  // ipCountryCache: simple LRU-ish trim if oversized. Capped to avoid the
  // unbounded-growth attack vector from rotating client IPs.
  const IP_CACHE_MAX = 10000;
  if (ipCountryCache.size > IP_CACHE_MAX) {
    const overshoot = ipCountryCache.size - IP_CACHE_MAX;
    const it = ipCountryCache.keys();
    for (let i = 0; i < overshoot; i++) ipCountryCache.delete(it.next().value);
  }
}

function addLeaderboardEntry(date, entry) {
  pruneOldLeaderboards();
  let board = dailyLeaderboards.get(date);
  if (!board) { board = []; dailyLeaderboards.set(date, board); }
  // First-attempt-only: ignore subsequent submissions from the same anonId.
  // Locks in the score the user committed to (Wordle/NYT model).
  if (board.some(e => e.anonId === entry.anonId)) return false;
  board.push(entry);
  persistDailyResult(date, entry);
  return true;
}

function sortLeaderboard(arr) {
  return [...arr].sort((a, b) => {
    if (a.won !== b.won) return a.won ? -1 : 1;
    if (a.won) {
      if (a.steps !== b.steps) return a.steps - b.steps;
      return (a.timeMs || 0) - (b.timeMs || 0);
    }
    return (a.closestHops ?? 999) - (b.closestHops ?? 999);
  });
}

// The day's best real results, at most `limit`. Empty until someone plays.
function getLeaderboard(date, limit = LEADERBOARD_MAX_ROWS) {
  // Prune on the READ path too. pruneOldLeaderboards otherwise only fires on a
  // submission (addLeaderboardEntry). Cheap (O(dates)).
  pruneOldLeaderboards();
  return sortLeaderboard(dailyLeaderboards.get(date) || []).slice(0, limit);
}

// A daily click check or win check can outlast the reply to the player, and
// the round (see 'navigate'). The board is public, so rows wait until nothing
// is being checked for that (date, id); then the attempt that ended first
// goes in first, so it stays first attempt only.
const DAILY_CHECK_WAIT_MS = 60_000; // then accept: the checks fail open anyway
const dailyQueues = new Map(); // "date|anonId" -> { busy, rows, done }
let releaseDailyWaits; // shutdown: add the waiting rows now
const dailyWaitsReleased = new Promise(r => { releaseDailyWaits = r; });

function dailyQueue(key) {
  let q = dailyQueues.get(key);
  if (!q) dailyQueues.set(key, q = { busy: new Set(), rows: [], done: null });
  return q;
}
function dropIdleDailyQueue(key, q) {
  if (!q.busy.size && !q.rows.length && !q.done && dailyQueues.get(key) === q) dailyQueues.delete(key);
}
// Hold the rows of `run`'s player until `promise` settles.
function trackDailyCheck(run, promise) {
  const q = dailyQueue(run.key);
  const tracked = promise.catch(e => logEvent('daily_check_error', { message: e && e.message }))
    .finally(() => { q.busy.delete(tracked); dropIdleDailyQueue(run.key, q); });
  q.busy.add(tracked);
}
const waitingDailyRows = () => [...dailyQueues.values()].map(q => q.done).filter(Boolean);
async function dailyChecksDone() {
  let busy;
  while ((busy = [...dailyQueues.values()].flatMap(q => [...q.busy])).length) await Promise.all(busy);
}

async function dailyQueueIdle(q) {
  let released = false;
  dailyWaitsReleased.then(() => { released = true; });
  while (q.busy.size && !released) await Promise.race([Promise.all(q.busy), dailyWaitsReleased]);
}

// row: { date, room, entry, records (the steps of the finished path), endedAt }
function addDailyRow(run, row) {
  const q = dailyQueue(run.key);
  run.row = row;
  q.rows.push(row);
  if (q.done) return;
  if (!q.busy.size) return commitDailyRows(run.key, q);
  q.done = within(dailyQueueIdle(q), DAILY_CHECK_WAIT_MS).then((v) => {
    if (v === LATE) logEvent('daily_check_wait_timeout', { pending: q.busy.size });
    q.done = null;
    commitDailyRows(run.key, q);
  }).catch(e => logEvent('daily_result_add_failed', { message: e && e.message }));
}

function commitDailyRows(key, q) {
  for (const row of q.rows.splice(0).sort((a, b) => a.endedAt - b.endedAt)) {
    row.committed = true;
    const bad = row.records.find(r => r.illegal);
    if (bad) {
      logEvent('daily_result_voided', { date: row.date, ...bad.illegal });
      continue;
    }
    // Now, not at game over: update_daily_name may have come in between.
    row.entry.name = row.room.dailyName || 'Anonymous';
    addLeaderboardEntry(row.date, row.entry);
  }
  dropIdleDailyQueue(key, q);
}

// The board entry for a finished path.
function dailyEntry(room, path, distances, won, timeMs) {
  const hops = (distances || []).filter(d => d != null && Number.isFinite(d));
  return {
    anonId: room.dailyAnonId,
    name: null, // read when the row is added
    country: room.dailyCountry || null,
    won,
    steps: Math.max(0, (path?.length || 1) - 1),
    timeMs,
    closestHops: hops.length ? Math.min(...hops) : null,
    // Full path lets the leaderboard's click-to-expand show real player
    // routes. Capped to keep payloads bounded if someone visits 100 articles.
    path: Array.isArray(path) ? path.slice(0, 50) : [],
    ts: Date.now(),
  };
}

// Called from game_over sites for daily rooms. Idempotent — relies on
// addLeaderboardEntry's first-attempt-only guard (per anonId).
function submitDailyToLeaderboard(room, gaveUp, at = Date.now()) {
  if (!room.daily || !room.dailyMeta || !room.dailyAnonId) return;
  if (room.dailySubmitted) return;
  room.dailySubmitted = true;
  // Singleplayer rooms have one entry; if multiplayer dailies are added later
  // this loop already supports multiple players per room.
  for (const [pid, rp] of room.players.entries()) {
    const won = !gaveUp && rp.finished;
    addDailyRow(room.dailyRun, {
      date: room.dailyMeta.date,
      room,
      entry: dailyEntry(room, rp.path, rp.distances, won,
        rp.finishTime || (room.startTime ? Date.now() - room.startTime : null)),
      records: [...rp.steps],
      endedAt: (won && rp.steps.at(-1)?.at) || at,
    });
  }
}

// Hardcoded blacklist — destinations we KNOW are bad regardless of what the
// pool data claims. Pool generation uses page views as a popularity proxy,
// but views ≠ backlinks (e.g. "1win" had 350K monthly views as a trending
// gambling brand but only 3 articles linking to it, making the game
// unwinnable). Add entries here when prod logs surface a sparse destination
// that the runtime guardrail caught. Survives restarts (in-memory blacklist
// below does not).
const HARDCODED_DAILY_BLACKLIST = new Set([
  '1win',                 // 3 backlinks (caught 2026-05-19)
  'Raindrop_cake',        // 6 backlinks (caught 2026-05-23, daily was unwinnable)
  // Content unsuitable for a shareable daily/random puzzle target.
  'Suicide_methods',
  'Suicide',
  'Self-harm',
  // The April pool (pre-denylist generator) carries these as daily-eligible
  // origins/destinations; the Oct 23 2026 daily landed on the murder case.
  // The generator's own denylist (scripts/generatePool.js) includes this set,
  // so later pools never contain them.
  'Dnepropetrovsk_maniacs',
  'Sexual_intercourse',
  'Sex',
  'Hentai',
  'Human_penis',
  'Opposition_to_pornography',
  // Biographies of murderers, terrorists and a sex offender: the title shape
  // says nothing, so by name. The autumn 2026 top lists carry several (a TV
  // series about serial killers).
  'Ed_Gein',
  'Jeffrey_Epstein',
  'Jeffrey_Dahmer',
  'Aileen_Wuornos',
  'Christa_Pike',
  'Lizzie_Borden',
  'Ted_Bundy',
  'Charles_Manson',
  'Ted_Kaczynski',
  'Osama_bin_Laden',
  'Khalid_Sheikh_Mohammed',
  'Luigi_Mangione',
  'Andrea_Yates',
  // An adult performer.
  'Bonnie_Blue',
]);

// In-memory blacklist of destinations the runtime guardrail has rejected
// this process lifetime. When a daily room rejects via startGameForRoom's
// MIN_BACKLINKS check, we add to this set AND clear today's cached daily so
// the next call re-derives — flipping the day's puzzle to the next
// deterministic pick. Self-healing: one user's failure fixes today's daily
// for every later viewer. Lost on restart (HARDCODED_DAILY_BLACKLIST is the
// permanent record; add to it after prod incidents).
const rejectedDailyDestinations = new Set();

// Pick a pair for a single date from the curated pool, optionally filtering
// out pairs whose origin/destination role-collide with previously-used words.
// Note: a previous origin CAN reappear as a future destination (and vice
// versa) — only same-role reuse is blocked.
//
// Fallback ladder (each step relaxes more) when the strict filter empties:
//   1. both origin AND destination unique          (best — strict no-repeat)
//   2. destination unique (origin may repeat)      (preserves variety where it matters most)
//   3. origin unique (destination may repeat)
//   4. full curated pool                            (last resort — repeats expected)
// Dailies never reuse a destination (or an origin, in that role) from the last
// DAILY_NO_REPEAT_DAYS dailies, capped so a small curated set still leaves a
// choice. The old rule was "never reuse, ever", which the ~30 eligible pairs
// exhausted in a month: from then on the fallback ladder served the same 30
// destinations over and over (163 dailies, 30 distinct destinations, one pair
// five times). A monthly pool refresh replaces the candidates anyway.
const DAILY_NO_REPEAT_DAYS = 60;
// Steady monthly views a daily destination needs (see pickDailyPairForDate).
// On the Oct 23 2026 pool, 200K turned 56 destinations into 48: 12 spikes out
// (Julia_Stiles, Theranos, Nathan_Fielder), 4 steady ones in (Shakira,
// Spain). Kim_Kardashian (214K) and Dolly_Parton (232K) sit just above it.
const DAILY_MIN_STEADY_VIEWS = 200000;
// People are held to a higher bar and capped. Two-word titles favour names,
// so on the Oct 23 2026 pool 46 of the 68 daily-eligible pairs ended on a
// person and about two dailies in three were people. A person destination
// must be really famous (steady views) or really popular in the pool's month
// (that month's views), and the daily never gives a person two days running
// or more than DAILY_PEOPLE_MAX_PER_WEEK in any 7 days. Which destinations
// are people comes from the pool (destinationIsPerson, scripts/tagPeople.js);
// a pool without the flag has no person rules.
const DAILY_PERSON_MIN_STEADY_VIEWS = 500000;
const DAILY_PERSON_MIN_MONTH_VIEWS = 1000000;
const DAILY_PEOPLE_MAX_PER_WEEK = 3;
// The person rules apply from this date. Earlier dailies replay as they were
// picked, so the deploy did not change the day it went out on (its board
// already held results for that day's puzzle).
const DAILY_PEOPLE_RULES_FROM = '2026-12-08';

function pickDailyPairForDate(date, recent) {
  const ymd = utcDateStr(date);
  const seed = parseInt(crypto.createHash('sha256').update(ymd).digest('hex').slice(0, 8), 16);
  const fullPool = puzzlePools.en?.pairs || [];
  // Daily curation rules:
  //   - Destination popularity: a household name. Pools built by the current
  //     generator carry each destination's steady views (the quietest of
  //     three 30-day windows), which must reach DAILY_MIN_STEADY_VIEWS. The
  //     single-window number let a news spike through: Julia_Stiles measured
  //     693K and was daily #168, though her usual month is 80-130K. Pools
  //     without the steady number fall back to that one window (>= 250K),
  //     and older ones still to the bucket label (easy).
  //   - A person destination also needs DAILY_PERSON_MIN_STEADY_VIEWS steady
  //     or DAILY_PERSON_MIN_MONTH_VIEWS in the pool's month (see above).
  //   - Distance: >=2 hops (no trivial 1-hop puzzles)
  //   - Destination word count: <=2 words (snappy + shareable; excludes
  //     titles like "UEFA Champions League" or "2026 in film")
  //   - Origin and destination both clear of the content denylist.
  const wordCount = (s) => (s || '').split('_').length;
  const isBadDest = (dest) => HARDCODED_DAILY_BLACKLIST.has(dest) || rejectedDailyDestinations.has(dest);
  const popular = (p) => p.views?.destinationSteady != null ? p.views.destinationSteady >= DAILY_MIN_STEADY_VIEWS
    : p.views?.destination != null ? p.views.destination >= 250000
    : p.viewRange?.[0] >= 100000;
  const personRules = ymd >= DAILY_PEOPLE_RULES_FROM;
  const famousPerson = (p) => (p.views?.destinationSteady ?? 0) >= DAILY_PERSON_MIN_STEADY_VIEWS
    || (p.views?.destination ?? 0) >= DAILY_PERSON_MIN_MONTH_VIEWS;
  const curated = fullPool.filter(p =>
    popular(p) &&
    (!personRules || !p.destinationIsPerson || famousPerson(p)) &&
    p.dist >= 2 &&
    wordCount(p.destination) <= 2 &&
    !isBadDest(p.destination) && // permanent + runtime blacklist
    !HARDCODED_DAILY_BLACKLIST.has(p.origin)
  );
  let pool = curated.length > 0 ? curated : fullPool;
  const eligible = pool;
  if (recent) {
    // Past dailies are judged by the current pool: a destination is a person
    // if any pair in the pool says so.
    // Before DAILY_PEOPLE_RULES_FROM nobody counts as a person, which gives
    // the old rules exactly.
    const people = new Set(personRules ? fullPool.filter(p => p.destinationIsPerson).map(p => p.destination) : []);
    const isPerson = (title) => people.has(title);
    // People cap: no person the day after a person, and at most
    // DAILY_PEOPLE_MAX_PER_WEEK in any 7 days (today and the 6 before).
    const lastSix = recent.slice(-6);
    const peopleThisWeek = lastSix.filter(e => isPerson(e.destination)).length;
    const lastWasPerson = recent.length > 0 && isPerson(recent[recent.length - 1].destination);
    if (lastWasPerson || peopleThisWeek >= DAILY_PEOPLE_MAX_PER_WEEK) {
      const noPeople = pool.filter(p => !isPerson(p.destination));
      if (noPeople.length > 0) pool = noPeople;
    }
    // No-repeat window. Destinations: a destination is not reused until the
    // other destinations of its kind (person or not) have had their turn, up
    // to DAILY_NO_REPEAT_DAYS dailies of that kind. Counting per kind keeps
    // the cap from running the smaller kind dry: with 14 non-person
    // destinations and 4+ non-person days a week, a window counted in days
    // over all destinations would block every one of them.
    // Origins: the window is capped by the number of distinct destinations,
    // not pairs: with 56 destinations and a 60-day window the strict step
    // ran dry on day 57 and the ladder's "origin unique" step then served
    // whichever few pairs were left, so one destination came up six times in
    // 120 days.
    const kinds = [true, false];
    const usedDestinations = new Set();
    for (const kind of kinds) {
      const count = new Set(eligible.filter(p => isPerson(p.destination) === kind).map(p => p.destination)).size;
      const window = Math.max(0, Math.min(DAILY_NO_REPEAT_DAYS, count - 1));
      if (window === 0) continue;
      const ofKind = recent.filter(e => isPerson(e.destination) === kind);
      for (const e of ofKind.slice(-window)) usedDestinations.add(e.destination);
    }
    const destinations = new Set(eligible.map(p => p.destination)).size;
    const originWindow = Math.max(0, Math.min(DAILY_NO_REPEAT_DAYS, destinations - 1));
    const usedOrigins = new Set(originWindow > 0 ? recent.slice(-originWindow).map(e => e.origin) : []);
    const candidates = [
      pool.filter(p => !usedOrigins.has(p.origin) && !usedDestinations.has(p.destination)),
      pool.filter(p => !usedDestinations.has(p.destination)),
      pool.filter(p => !usedOrigins.has(p.origin)),
      pool,
    ];
    pool = candidates.find(c => c.length > 0) || pool;
  }
  if (pool.length === 0) return null;
  return pool[seed % pool.length];
}

// Cache resolved dailies per date. The walk-from-launch logic is O(N days),
// so caching matters once we're 30+ days deep. Lost on restart but determinism
// guarantees identical results when rebuilt.
const dailyChallengeCache = new Map();

// Resolve today's (or any date's) daily challenge. Walks forward from launch
// to the requested date, accumulating used origins/destinations and picking
// each day's pair under the no-repeat constraint. Same-role reuse blocked;
// cross-role swaps allowed (yesterday's destination → today's origin OK).
function getDailyChallenge(date = new Date()) {
  const ymd = utcDateStr(date);
  if (dailyChallengeCache.has(ymd)) return dailyChallengeCache.get(ymd);
  const targetMs = Date.parse(ymd + 'T00:00:00Z');
  if (isNaN(targetMs) || targetMs < DAILY_LAUNCH_MS) return null;
  // Reject future dates. The forward-walk below runs from launch to the target
  // one day at a time; a crafted far-future date (e.g. ?date=9999-12-31) would
  // otherwise spin millions of iterations — each a sha256 + full-pool filter —
  // and cache an entry per day: an unauthenticated CPU/memory DoS. There is no
  // daily for a day that hasn't started yet.
  if (targetMs > Date.parse(utcDateStr() + 'T00:00:00Z')) return null;
  // Past dailies in order; the picker looks at the last DAILY_NO_REPEAT_DAYS.
  const recent = [];
  let result = null;
  for (let cur = DAILY_LAUNCH_MS; cur <= targetMs; cur += DAY_MS) {
    const curDate = new Date(cur);
    const curYmd = utcDateStr(curDate);
    if (dailyChallengeCache.has(curYmd)) {
      const cached = dailyChallengeCache.get(curYmd);
      if (cached) recent.push(cached);
      if (curYmd === ymd) result = cached;
      continue;
    }
    const pair = pickDailyPairForDate(curDate, recent);
    if (!pair) { dailyChallengeCache.set(curYmd, null); continue; }
    const dailyNumber = Math.max(1, Math.floor((cur - DAILY_LAUNCH_MS) / DAY_MS) + 1);
    const entry = {
      date: curYmd,
      dailyNumber,
      origin: pair.origin,
      destination: pair.destination,
      parDist: pair.dist,
    };
    dailyChallengeCache.set(curYmd, entry);
    recent.push(entry);
    if (curYmd === ymd) result = entry;
  }
  return result;
}

// Range overlap: does entry's viewRange overlap with requested?
// Null requested range = accept anything.
function rangeMatches(entry, requested) {
  if (!requested) return true;
  if (!entry.viewRange) return true;
  const [a, b] = entry.viewRange;
  const [c, d] = requested;
  // Strict overlap: the pool's buckets share their edges (medium ends at
  // 500K, easy starts there), and an inclusive test let a request for one
  // bucket take entries of the next. The generator then labelled those picks
  // with the requested bucket, which is how medium pairs became "easy" and
  // reached the daily.
  return a < d && c < b;
}

function pickFromPool(kind, lang, viewRange) {
  const pool = puzzlePools[lang];
  if (!pool) return null;
  const entries = pool[kind === 'pair' ? 'pairs' : 'triples'];
  if (!entries || entries.length === 0) return null;
  // First narrow to entries whose view-range overlaps the request.
  const matching = entries.filter(e => rangeMatches(e, viewRange));
  const candidates = matching.length > 0 ? matching : entries; // last-resort: any entry
  return candidates[Math.floor(Math.random() * candidates.length)];
}

// Mine single article titles out of the pool for the `?` random-word button.
// Restricted to "hubs" (titles in ≥2 pool entries) so two independent `?`
// clicks produce a pair that's likely solvable — single-appearance terminals
// (Jesse_Itzler: 103 backlinks, 0 hop2) were causing unwinnable games in
// production. See HUB_MIN_APPEARANCES note above.
function pickWordFromPool(lang, viewRange, excludeSet) {
  const pool = puzzlePools[lang];
  if (!pool) return null;
  const hubs = pool.hubs || new Set();
  const candidates = [];
  for (const p of (pool.pairs || [])) {
    if (rangeMatches(p, viewRange)) { candidates.push(p.origin, p.destination); }
  }
  for (const t of (pool.triples || [])) {
    if (rangeMatches(t, viewRange)) { candidates.push(...t.targets); }
  }
  if (candidates.length === 0) return null;
  // Dedup same title appearing as both origin and destination in different pairs.
  let unique = [...new Set(candidates)];
  // Filter to hubs. Fall back to the full set if no hubs match this viewRange
  // (e.g., a thin difficulty bucket) — better a single-appearance title than
  // a 500 error.
  if (hubs.size > 0) {
    const hubsOnly = unique.filter(t => hubs.has(t));
    if (hubsOnly.length > 0) unique = hubsOnly;
  }
  // Remove recent picks so rapid clicking doesn't re-serve the same word.
  // If the exclusion empties the set, fall back to the full pool — better a
  // repeat than no result.
  if (excludeSet && excludeSet.size > 0) {
    const filtered = unique.filter(c => !excludeSet.has(c));
    if (filtered.length > 0) unique = filtered;
  }
  return unique[Math.floor(Math.random() * unique.length)];
}

// Per-player sliding window of recent `?` picks. Prevents the pool from
// serving the same word twice in a short burst of clicks.
const RECENT_PICKS_MAX = 20;
const recentPicks = new Map(); // playerId -> string[]
function rememberPick(playerId, word) {
  if (!playerId || !word) return;
  let list = recentPicks.get(playerId);
  if (!list) { list = []; recentPicks.set(playerId, list); }
  list.push(word);
  if (list.length > RECENT_PICKS_MAX) list.shift();
}
function getRecentPicks(playerId) {
  const list = recentPicks.get(playerId);
  return list ? new Set(list) : new Set();
}

async function getRandomPair(viewRange, lang = DEFAULT_LANG) {
  // Try the pool first — most games will never touch Wikipedia.
  const pooled = pickFromPool('pair', lang, viewRange);
  if (pooled) {
    // Pool entries are already canonical (validated at generation time), so
    // the caller can skip resolveRedirect → saves 2 API calls / ~300ms.
    return { origin: pooled.origin, destination: pooled.destination, fromPool: true };
  }

  // Pool empty / no match — fall through to live generation, with pool fallback
  // on any failure (429 or otherwise).
  try {
    const articles = await getGoodRandomArticles(2, viewRange, lang);
    if (articles.length >= 2 && normalizeArticle(articles[0]) !== normalizeArticle(articles[1])) {
      return { origin: articles[0], destination: articles[1] };
    }
    const retry = await getGoodRandomArticles(2, viewRange, lang);
    if (retry.length >= 2 && normalizeArticle(retry[0]) !== normalizeArticle(retry[1])) {
      return { origin: retry[0], destination: retry[1] };
    }
  } catch (e) {
    console.warn(`[pool] live pair gen failed (${e.message}) — falling back to any pool entry`);
    const any = pickFromPool('pair', lang, null);
    if (any) return { origin: any.origin, destination: any.destination };
  }
  // Last-resort hardcoded fallback.
  return { origin: 'Pizza', destination: 'Moon' };
}

// Safe mode rooms: redraw while the pick holds an adult title. The curated pool
// is clean already (the generator denylist), so this only matters for live
// generation, the fallback when the pool has nothing for the difficulty.
async function getSafeRandomPair(room, viewRange, lang) {
  let pair = await getRandomPair(viewRange, lang);
  for (let i = 0; i < 4 && safeModeOn(room) && firstExplicitTitle([pair.origin, pair.destination]); i++) {
    pair = await getRandomPair(viewRange, lang);
  }
  return pair;
}
async function getSafeRandomTriple(room, viewRange, lang) {
  let triple = await getRandomTriple(viewRange, lang);
  for (let i = 0; i < 4 && safeModeOn(room) && firstExplicitTitle(triple.targets); i++) {
    triple = await getRandomTriple(viewRange, lang);
  }
  return triple;
}

async function getRandomTriple(viewRange, lang = DEFAULT_LANG) {
  const pooled = pickFromPool('triple', lang, viewRange);
  if (pooled) return { targets: pooled.targets.slice() };

  try {
    const articles = await getGoodRandomArticles(3, viewRange, lang);
    const norms = articles.map(a => normalizeArticle(a));
    if (norms.length === 3 && new Set(norms).size === 3) {
      return { targets: [articles[0], articles[1], articles[2]] };
    }
    const retry = await getGoodRandomArticles(3, viewRange, lang);
    const rNorms = retry.map(a => normalizeArticle(a));
    if (rNorms.length === 3 && new Set(rNorms).size === 3) {
      return { targets: [retry[0], retry[1], retry[2]] };
    }
  } catch (e) {
    console.warn(`[pool] live triple gen failed (${e.message}) — falling back to any pool entry`);
    const any = pickFromPool('triple', lang, null);
    if (any) return { targets: any.targets.slice() };
  }
  return { targets: ['Moon', 'Dinosaur', 'Jazz'] };
}

function normalizeArticle(name) {
  return (name || '').replace(/_/g, ' ').toLowerCase();
}

// The key every wiki cache stores entries under: `<lang>:<title>` (always
// `en:` now; see WIKI_HOSTS), with the title spelled as Wikipedia tells pages
// apart: spaces for underscores, first letter upper case, the rest as given.
// It was normalizeArticle() until Dec 2026, but titles that differ only in
// case can be different pages: PIZZA redirects to "Pizza (disambiguation)".
// One lookup of it answered for "Pizza" too, and every player there had their
// real links refused for up to 24 hours.
// Only plain spaces and a-z are folded. Two keys for one page cost a request;
// one key for two pages gives wrong answers, and JavaScript folds more than
// Wikipedia does: \s takes U+FEFF and tabs ("New\tYork" is an invalid title),
// toUpperCase() changes letters Wikipedia keeps ('ß', Georgian). NFC comes
// first, as on Wikipedia: "I" + U+0307 is the letter "İ", "i" + U+0307 is not.
function cacheKey(lang, title) {
  const t = (title || '').normalize('NFC').replace(/[_ ]+/g, ' ').replace(/^ | $/g, '');
  return `${lang || DEFAULT_LANG}:${t.replace(/^[a-z]/, c => c.toUpperCase())}`;
}

// Link sets hold normalizeArticle() keys, which are lower case, but Wikipedia
// titles are case-sensitive after the first character. Code that fetched a
// set member used to send the key back as a title and got a different page:
// `united_states` is a redirect stub with 3 links, and `nazi_germany` has 0
// backlinks. The answer was cached under the real page's key. Dec 2026 prod
// logs: 121 of 2,382 destination builds (5%) got a broken hop1
// (Albert_Einstein: 0 backlinks), and 98% of legal_move_cache_repair events
// came from titles with a capital after the first letter.
// Each set built from a Wikipedia answer now keeps the real spelling of every
// title its key can't rebuild (a capital after the first letter, a first
// letter that doesn't upper-case simply), as ONE '\n'-joined string. Real
// pages: 21-85% of titles (avg ~43%). Measured on a synthetic full cache
// (5,000 sets of 800 JSON-parsed titles, ~290 MB): a Map of every real title
// added ~470 MB, a 64-title sample ~70 MB (and it ran out: once its 64 were
// cached the distance check had nothing left to fetch), the joined string
// ~50 MB at the real share. Prod ran at ~240 MB for the whole process.
// When a page lists two spellings of one key, both are kept: they can be
// different pages (PIZZA and Pizza), and with only the first one the distance
// check missed every path through the other.
function naiveWikiTitle(norm) {
  const t = norm.replace(/ /g, '_');
  return t.charAt(0).toUpperCase() + t.slice(1);
}
// Add a title from a Wikipedia answer. `pending` (a Map: key -> spellings)
// collects the exceptions while a fetch runs; finishWikiTitles joins them once
// (repeated string concatenation would build a rope node per title).
function addWikiTitle(set, rawTitle, pending) {
  const norm = normalizeArticle(rawTitle);
  const title = rawTitle.replace(/ /g, '_');
  const naive = naiveWikiTitle(norm);
  if (!set.has(norm)) {
    set.add(norm);
    if (title !== naive) pending.set(norm, [title]);
    return;
  }
  // A key that isn't in `pending` was added as its naive title.
  const known = pending.get(norm) || [naive];
  if (!known.includes(title)) pending.set(norm, [...known, title]);
}
function finishWikiTitles(set, pending) {
  if (!pending.size) return;
  const added = [...pending.values()].flat().join('\n');
  set.wikiCase = set.wikiCase ? `${set.wikiCase}\n${added}` : added;
}
// One title added after the fetch (isLegalMove's cache repair).
function rememberWikiTitle(set, rawTitle) {
  const pending = new Map();
  const norm = normalizeArticle(rawTitle);
  if (set.has(norm)) {
    // Another click repaired this key first, maybe with another spelling.
    const title = rawTitle.replace(/ /g, '_');
    const known = wikiTitlesOf(set)(norm);
    if (known.includes(title)) return;
    // A naive title that stands alone is not in wikiCase yet.
    const naiveOnly = known.length === 1 && known[0] === naiveWikiTitle(norm);
    pending.set(norm, naiveOnly ? [known[0], title] : [title]);
  } else {
    addWikiTitle(set, rawTitle, pending);
  }
  finishWikiTitles(set, pending);
}
// Returns a function from a set member (a lower-case key) to its real titles:
// one, or more when the page lists several spellings. A key with no stored
// spelling is its naive title.
function wikiTitlesOf(set) {
  const real = new Map();
  if (set.wikiCase) {
    for (const t of set.wikiCase.split('\n')) {
      const k = normalizeArticle(t);
      if (real.has(k)) real.get(k).push(t); else real.set(k, [t]);
    }
  }
  return k => real.get(k) || [naiveWikiTitle(k)];
}
// Up to n real titles of set members that pass `keep(key, title)`, in random
// order, drawn from the whole set.
function sampleWikiTitles(set, n, keep = () => true) {
  if (!set || !(n > 0)) return [];
  const titlesOf = wikiTitlesOf(set);
  const keys = [...set];
  const out = [];
  for (let i = 0; i < keys.length && out.length < n; i++) {
    const j = i + Math.floor(Math.random() * (keys.length - i));
    [keys[i], keys[j]] = [keys[j], keys[i]];
    const titles = titlesOf(keys[i]);
    const first = Math.floor(Math.random() * titles.length);
    for (let k = 0; k < titles.length; k++) {
      const title = titles[(first + k) % titles.length];
      if (out.length < n && keep(keys[i], title)) out.push(title);
    }
  }
  return out;
}

// Resolve Wikipedia redirects to canonical title
async function resolveRedirect(title, lang = DEFAULT_LANG) {
  const key = cacheKey(lang, title);
  const cached = cacheGet(redirectCache, key);
  if (cached !== undefined) { perfCount('redirectCacheHit'); return cached; }
  perfCount('redirectCacheMiss');
  return coalesceWiki(`redirect:${key}`, async () => {
    const c2 = cacheGet(redirectCache, key);
    if (c2 !== undefined) return c2;
    try {
      const data = await wikiAPI({ action: 'query', titles: title.replace(/ /g, '_'), redirects: '1' }, lang);
      const pages = data.query?.pages || {};
      const page = Object.values(pages)[0];
      const resolved = (page && !page.missing) ? page.title.replace(/ /g, '_') : title;
      cacheSet(redirectCache, key, resolved);
      return resolved;
    } catch (e) {
      return title;
    }
  });
}

// ─── Wikipedia API for distance calculation ───
// LRU-ish caches with size + TTL bounds. Long-running servers otherwise grow
// unbounded since every navigated article gets cached indefinitely.
const CACHE_MAX = 5000;
// Wikipedia links/backlinks change rarely. 24h lets a warm process amortise
// initial fetches across many games and shields us from rate limits.
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 h
const linkCache = new Map(); // title -> { value: Set, expires: number }
const backlinkCache = new Map(); // title -> { value: Set, expires: number }
// Marathon's per-click hit detection calls resolveRedirect on every nav, even
// for articles that aren't the target. Without a cache that's a Wikipedia
// roundtrip on every link click — visibly laggy on localhost. Cache the
// resolved canonical title so revisits and common misses are instant.
const redirectCache = new Map(); // lang|title -> { value: string, expires: number }
// Redirects-pointing-AT-a-page cache. Previously getRedirectsTo was only
// called from cacheDestination — but it ran fresh on every game start, so
// 5 games targeting Earth = 5 identical fetches. With a 24h cache, popular
// destinations are paid once.
const aliasCache = new Map(); // lang|title -> { value: Set, expires: number }

function cacheGet(cache, key) {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.expires < Date.now()) { cache.delete(key); return undefined; }
  // Touch: move to end so recent keys survive eviction
  cache.delete(key);
  cache.set(key, entry);
  return entry.value;
}

function cacheSet(cache, key, value, ttlMs = CACHE_TTL_MS) {
  cache.delete(key); // a renewed entry needs no new slot, and becomes the newest
  if (cache.size >= CACHE_MAX) {
    // Evict oldest (first) key — Map iterates insertion order
    const firstKey = cache.keys().next().value;
    if (firstKey !== undefined) cache.delete(firstKey);
  }
  cache.set(key, { value, expires: Date.now() + ttlMs });
}

// In-flight request coalescing. When N concurrent callers ask for the same
// (lang, title) and the cache is cold, we'd otherwise issue N identical HTTP
// requests to Wikipedia — exactly the pattern that triggered the 145-error
// 429 burst we saw in prod logs (popular destinations like Earth/Mexico
// fanned out simultaneously across game starts + navigates). With coalescing
// the first caller does the fetch and the rest await the same Promise.
//
// Queue priority (see withWikiPriority below) belongs to the shared request,
// not to whichever caller started it. The request runs under its own context
// object, seeded from the first caller; a player-facing caller that joins
// raises it to high, which promotes the waiter it already has in the queue and
// every page and retry it issues after that. This is the common case, not an
// edge: each click launches a background computeDistance whose first fetch is
// getPageLinks(newArticle), and the player's next click check needs exactly
// that set. Without promotion the click check would wait on a low-priority
// request stuck behind all the background work queued ahead of it.
const inFlightWiki = new Map(); // namespaced-key -> { promise, ctx }
function coalesceWiki(key, fn) {
  const caller = wikiPriority.getStore();
  const existing = inFlightWiki.get(key);
  if (existing) {
    if (caller?.high) existing.ctx.high = true;
    if (!isBulk(caller)) existing.ctx.bulk = false; // a real game now needs it
    // It may be waiting out the minute's share, which no longer holds it, and
    // nothing else would wake the queue.
    scheduleWikiPump();
    return existing.promise;
  }
  const bulk = !caller?.high && isBulk(caller);
  const ctx = { high: !!caller?.high, bulk, parent: bulk ? caller : null };
  const promise = wikiPriority.run(ctx, async () => {
    try { return await fn(); }
    finally { inFlightWiki.delete(key); }
  });
  inFlightWiki.set(key, { promise, ctx });
  return promise;
}

// Cap how long a single 429 retry can wait. Wikipedia's Retry-After can be
// large (60s+) under heavy load — that would stall navigate handlers way
// past any reasonable p99 budget. Better to fail fast and let the client
// surface the issue than wedge the connection.
const RETRY_AFTER_MAX_MS = 5000;

function parseRetryAfter(headerValue) {
  if (!headerValue) return null;
  const seconds = parseInt(headerValue, 10);
  if (!isNaN(seconds) && seconds >= 0) return Math.min(seconds * 1000, RETRY_AFTER_MAX_MS);
  // RFC 7231 also allows HTTP-date format
  const dateMs = Date.parse(headerValue);
  if (!isNaN(dateMs)) return Math.min(Math.max(0, dateMs - Date.now()), RETRY_AFTER_MAX_MS);
  return null;
}

// Global cap on concurrent outbound Wikipedia/Wikimedia requests. A single
// player navigating through uncached articles fans out many parallel
// getPageLinks/getBacklinks (computeDistance's 2-hop neighborhood expansion,
// the move-legality check, background destination caching) — which used to
// burst past Wikipedia's anonymous rate limit and trip a wave of 429s. Excess
// requests queue here; combined with the per-request retry/backoff that honors
// Retry-After, this keeps us under the limit. 4 is conservative for anonymous
// (origin=*) traffic.
// Two limits, both enforced: a CONCURRENCY cap (≤ N requests in flight) AND a
// minimum INTERVAL between request starts (a rate cap). Concurrency alone isn't
// enough — N fast requests still produce N × (1/latency) req/s, which is what
// tripped Wikipedia's per-IP 429s during a uncached-navigation burst. The
// interval paces sustained bursts; the cap bounds parallelism.
const WIKI_MAX_CONCURRENT = 4;
const WIKI_MIN_INTERVAL_MS = 100; // ≥ this between starts → ~10 req/s ceiling
// A third limit, per minute, because that is how Wikimedia counts: 200
// requests a minute for a client that isn't logged in but names itself in its
// User-Agent (mediawiki.org/wiki/Wikimedia_APIs/Rate_limits, new in 2026).
// The two gates above allow 600. Dec 24-28 2026 prod: every 429 on this
// version came with a marathon running, about 25 s after its start, once its
// target builds had sent ~200 requests; then every player's click checks were
// refused with it. Background work stops at a share of the limit, so the rest
// is there for clicks. Player requests are never held: at worst they get the
// 429 they would have got anyway.
// Raise WIKI_LIMIT_PER_MIN if Wikimedia ever grants us more (a logged-in
// client with an established account gets 2000).
const WIKI_LIMIT_PER_MIN = Number(process.env.WIKI_LIMIT_PER_MIN) || 200;
// Env override for the offline scripts, which have no players to leave room for.
const WIKI_LOW_PER_MIN = Number(process.env.WIKI_LOW_PER_MIN) || Math.round(WIKI_LIMIT_PER_MIN * 0.75);
// When players alone fill that share, it goes on at a trickle (a game's
// distances and a round's first target come from here), as long as that leaves
// a little room under the limit.
const WIKI_LOW_TRICKLE_PER_MIN = Math.round(WIKI_LIMIT_PER_MIN * 0.15);
const WIKI_TRICKLE_CEILING = Math.round(WIKI_LIMIT_PER_MIN * 0.95);
// Bulk runs in a quiet minute, and at a trickle in a busy one, so the marathon
// stock still fills on a busy evening (one target in about two minutes).
const WIKI_BULK_PER_MIN = Math.round(WIKI_LOW_PER_MIN * 0.5);
const WIKI_BULK_TRICKLE_PER_MIN = Math.round(WIKI_LOW_PER_MIN * 0.13);
const WIKI_MINUTE_MS = 60 * 1000;
const wikiStarts = [];     // when each request of the last minute started, oldest first
const wikiLowStarts = [];  // the ones below player priority among them
const wikiBulkStarts = []; // the bulk ones among those
// How many of `starts` are less than a minute old. Any 60 s of ours holds at
// most this many, so it doesn't matter where Wikimedia's own minute begins.
function startsLastMinute(starts) {
  const since = Date.now() - WIKI_MINUTE_MS;
  while (starts.length && starts[0] <= since) starts.shift();
  return starts.length;
}
let wikiInFlight = 0;
let wikiLastStart = 0;

// Player-facing requests go first. Every server-side Wikipedia call shares the
// gates above, and the click check a player sits waiting on (navigate →
// isLegalMove → resolveRedirect + getPageLinks, then the win check) used to
// queue FIFO behind background work: cacheDestination's aliases + hop1 + 30
// hop2 backlink fetches per game start, computeDistance's live verification
// (up to 20 getPageLinks per navigate), marathon candidate warming, the daily
// warm. Oct 18 prod: 1.45% of /action took >3s (p99 10s, max 33s), hourly
// slow-request counts tracked 429 counts at r=0.95, and one
// cacheDestination('BBC') took 44s. Under 429s a click check loses time two
// ways: backoff after its own 429s (Retry-After, clamped to 5s, up to twice
// per call) and the wait for a slot behind the background fetches queued
// ahead of it. Priority removes only the wait. The backoff and the 8s request
// timeout are untouched and can reach that p99/max by themselves, so expect
// the tail to shrink by the wait's share, not vanish. Stubbed, two 429s with
// Retry-After: 1 behind 30 queued fetches: 3.0s of queue wait before, 0.03s
// after, the 2s of backoff the same (scripts/testWikiPriority.js 1c).
// Wikipedia's limit is the constraint, so the gates stay as they are; only
// the order changes.
//
// Priority is an AsyncLocalStorage context { high }: withWikiPriority(fn) runs
// fn's requests high, retries and later pages included (they read the same
// store); no store means background. Wrap the awaited call, not the handler
// around it: the store follows every promise and timer created inside the
// span, so fire-and-forget work launched in it would run high too.
// inWikiBackground drops the store for work that has to sit inside a span. It
// uses run(undefined), not exit(): on Node 22 exit() works by disabling the
// storage, coalesceWiki's own run() re-enables it, and from then on the rest
// of the callback sees the caller's high store again. In a background
// Promise.all, only the first fetch stayed low.
const wikiPriority = new AsyncLocalStorage();
function withWikiPriority(fn) { return wikiPriority.run({ high: true }, fn); }
function inWikiBackground(fn) { return wikiPriority.run(undefined, fn); }
// Bulk: below background. Marathon's candidate warm-up is the one user. A
// marathon room warms up to 40 destinations (~35 requests each), and as plain
// background that queued FIFO ahead of every other room's background work:
// with one marathon running, a classic game's destination cache (its pods'
// distances) and a daily start waited behind it for half a minute. Bulk
// starts only when no other background request is waiting, with the same
// kind of starvation guard as background behind high (WIKI_MAX_BULK_SKIPS).
function inWikiBulk(fn) { return wikiPriority.run({ high: false, bulk: true }, fn); }
// A bulk request started inside a destination build stops being bulk when the
// build does (`parent`: see coalesceWiki and cacheDestination).
function isBulk(ctx) { return !!ctx?.bulk && (!ctx.parent || isBulk(ctx.parent)); }

// One arrival-ordered list. Each waiter holds the context object it was queued
// under, live, so coalesceWiki can promote it while it waits. The pump starts
// the oldest high waiter, else the oldest waiter: FIFO within each class.
// Starvation guard: a high start that jumps a waiting low counts as a skip,
// and after WIKI_MAX_LOW_SKIPS in a row the oldest low goes next, so
// background work keeps at least one start in five however much player
// traffic queues. (Player requests are sparse today, a few per click, so the
// guard rarely fires.)
const WIKI_MAX_LOW_SKIPS = 4;
let wikiLowSkips = 0;
const WIKI_MAX_BULK_SKIPS = 4;
let wikiBulkSkips = 0;
let wikiPumpImmediate = false;
const wikiWaiters = []; // { ctx, start }
function acquireWikiSlot() {
  const ctx = wikiPriority.getStore();
  const queuedAt = Date.now();
  perfMax('wikiQueueDepth', wikiWaiters.length + 1);
  return new Promise(start => {
    wikiWaiters.push({ ctx, start: () => {
      // Read ctx.high at start, not at queue time: coalesceWiki can promote.
      perfSample(ctx?.high ? 'wikiWaitHighMs' : 'wikiWaitLowMs', Date.now() - queuedAt);
      start();
    } });
    scheduleWikiPump();
  });
}
// Acquire and release don't pump inline. They schedule one pump for after the
// current burst of promise continuations, so choosing who starts next sees
// everything that burst queued. A finished request is usually one step of a
// chain (the click check's resolveRedirect → getPageLinks pages → the win
// check), and the next step is queued by continuations that run just after
// the slot is released. An inline pump gave that slot to the oldest
// background waiter before the next step existed, so the step waited for
// another slot to free: about a quarter of a response time per step once
// slow responses make the concurrency cap bind. Against a stubbed Wikipedia
// at 150-1500ms per response under steady background load, a 3-step click
// check averaged 3.2s inline vs 2.7s deferred (2.5s floor). setImmediate runs
// after those continuations; the gates are unchanged. Guarded by
// scripts/testWikiPriority.js (1b).
function scheduleWikiPump() {
  if (wikiPumpImmediate) return;
  wikiPumpImmediate = true;
  setImmediate(() => { wikiPumpImmediate = false; pumpWikiQueue(); });
}
// After a 429, background work holds off until Wikipedia's Retry-After (1-5s)
// so the remaining budget goes to click checks. Without this every queued
// background fetch kept firing into the limit: a 30-player load test logged
// 97 429s in two minutes and click checks stalled 10-30s in the backoff.
let wikiLowPausedUntil = 0;
function pauseWikiBackground(ms) {
  wikiLowPausedUntil = Math.max(wikiLowPausedUntil, Date.now() + Math.min(Math.max(ms || 1000, 1000), 5000));
}
// May background work start now? Not in a pause after a 429, and only at a
// trickle once the last minute holds its share.
function wikiLowOpen() {
  if (Date.now() < wikiLowPausedUntil) return false;
  const all = startsLastMinute(wikiStarts);
  return all < WIKI_LOW_PER_MIN || (all < WIKI_TRICKLE_CEILING && startsLastMinute(wikiLowStarts) < WIKI_LOW_TRICKLE_PER_MIN);
}
function wikiBulkOpen() {
  return startsLastMinute(wikiStarts) < WIKI_BULK_PER_MIN || startsLastMinute(wikiBulkStarts) < WIKI_BULK_TRICKLE_PER_MIN;
}
function nextWikiWaiter() {
  const hi = wikiWaiters.findIndex(w => w.ctx?.high);
  if (!wikiLowOpen()) return hi; // -1 = nothing may start yet
  const lo = wikiWaiters.findIndex(w => !w.ctx?.high && !isBulk(w.ctx));
  const bulk = wikiBulkOpen() ? wikiWaiters.findIndex(w => !w.ctx?.high && isBulk(w.ctx)) : -1;
  // The oldest waiter below player priority that may start.
  const bg = lo < 0 ? bulk : bulk < 0 ? lo : Math.min(lo, bulk);
  if (bg < 0 || (hi >= 0 && hi < bg)) return hi;
  if (hi > bg && wikiLowSkips < WIKI_MAX_LOW_SKIPS) { wikiLowSkips++; return hi; }
  wikiLowSkips = 0; // a background (or bulk) waiter starts now
  // Among background waiters, plain background goes before bulk, up to
  // WIKI_MAX_BULK_SKIPS in a row while an older bulk waiter sits there.
  if (bg === lo) return lo;
  if (lo > 0 && wikiBulkSkips < WIKI_MAX_BULK_SKIPS) { wikiBulkSkips++; return lo; }
  wikiBulkSkips = 0;
  return bulk;
}
// One timer, set to the earliest time asked for. It used to be a flag: while
// it waited out a pause after a 429 (up to 5 s), a player request that only
// had to wait 100 ms for its turn got no timer of its own.
let wikiPumpTimer = null;
let wikiPumpAt = 0;
function pumpWikiQueueIn(ms) {
  const at = Date.now() + ms;
  if (wikiPumpTimer && wikiPumpAt <= at) return;
  clearTimeout(wikiPumpTimer);
  wikiPumpAt = at;
  wikiPumpTimer = setTimeout(() => { wikiPumpTimer = null; pumpWikiQueue(); }, ms);
}
function pumpWikiQueue() {
  if (!wikiWaiters.length || wikiInFlight >= WIKI_MAX_CONCURRENT) return;
  const wait = wikiLastStart + WIKI_MIN_INTERVAL_MS - Date.now();
  if (wait > 0) return pumpWikiQueueIn(wait);
  const idx = nextWikiWaiter();
  if (idx < 0) {
    // Only background waiters, and none may start: wake when the pause ends,
    // or when the oldest start of the last minute no longer counts.
    const now = Date.now();
    return pumpWikiQueueIn(Math.max(10, now < wikiLowPausedUntil ? wikiLowPausedUntil - now : wikiStarts[0] + WIKI_MINUTE_MS - now));
  }
  const [next] = wikiWaiters.splice(idx, 1);
  wikiLastStart = Date.now();
  wikiInFlight++;
  wikiStarts.push(wikiLastStart);
  if (!next.ctx?.high) {
    wikiLowStarts.push(wikiLastStart);
    if (isBulk(next.ctx)) wikiBulkStarts.push(wikiLastStart);
  }
  perfMax('wikiPerMin', startsLastMinute(wikiStarts));
  startsLastMinute(wikiLowStarts); startsLastMinute(wikiBulkStarts); // drop the old ones: nothing else may read these for days
  next.start();
  if (wikiWaiters.length) pumpWikiQueue(); // let the interval gate the next one
}
function releaseWikiSlot() {
  wikiInFlight--;
  scheduleWikiPump();
}

// perf_summary counter name for a request, by what it asks Wikipedia for.
// Before these, the logs showed 64K requests a day and no way to tell which
// code path sent them. Every attempt counts (retries too), so the kinds add
// up to wikiRequests.
function wikiRequestKind(params) {
  if (params.list === 'backlinks') return 'wikiReqBacklinks';
  if (params.prop === 'links') return params.pltitles ? 'wikiReqProbe' : 'wikiReqLinks';
  if (params.prop === 'redirects') return 'wikiReqAliases';
  if (params.redirects && !params.prop && !params.list) return 'wikiReqRedirect';
  return 'wikiReqOther';
}

function wikiAPIOnce(params, lang = DEFAULT_LANG) {
  let sentAt = 0;
  return acquireWikiSlot().then(() => new Promise((resolve, reject) => {
    sentAt = Date.now();
    perfCount(wikiRequestKind(params));
    const ctx = wikiPriority.getStore();
    perfCount(ctx?.high ? 'wikiReqHigh' : isBulk(ctx) ? 'wikiReqBulk' : 'wikiReqLow');
    const qs = new URLSearchParams({ ...params, format: 'json', origin: '*' });
    const host = WIKI_HOSTS[lang] || WIKI_HOSTS[DEFAULT_LANG];
    const reqUrl = `https://${host}/w/api.php?${qs}`;
    const req = https.get(reqUrl, { headers: { 'User-Agent': WIKI_USER_AGENT } }, (res) => {
      let data = '';
      // A response cut off mid-body by a clean FIN (a short Content-Length
      // body, or a chunked one missing its last chunk) fires neither 'end' nor
      // a request 'error', and the timeout below goes with the socket. Node
      // destroys res as aborted but emits 'error' only if res has a listener,
      // so without these two the Promise never settled: its slot never came
      // back (four of those and every Wikipedia call waits forever) and its
      // coalesceWiki entry stayed, hanging every later caller of that key,
      // e.g. each click check from that article. Reproduced on Node 22 against
      // a local socket; guarded by scripts/testWikiApi.js.
      res.on('error', reject);
      res.on('close', () => { if (!res.complete) reject(new Error('wiki response aborted')); });
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        // Rate-limit / upstream error → Wikipedia returns HTML, not JSON. Let
        // the caller retry with backoff rather than bubbling a parse error
        // that poisons distance caches. Attach status + Retry-After hint so
        // the retry loop can honor them.
        if (res.statusCode === 429) { perfCount('wiki429'); pauseWikiBackground(parseRetryAfter(res.headers['retry-after'])); }
        if (res.statusCode && res.statusCode >= 400) {
          const err = new Error(`wiki http ${res.statusCode}`);
          err.status = res.statusCode;
          err.retryAfterMs = parseRetryAfter(res.headers['retry-after']);
          return reject(err);
        }
        try {
          const parsed = JSON.parse(data);
          // MediaWiki reports many failures as HTTP 200 + {"error":{...}}
          // (maxlag, ratelimited, internal_api_error, badtitle…). Treating
          // those as success poisoned downstream caches: countBacklinks saw
          // `data.query === undefined`, computed 0, and cached "0 backlinks"
          // for 7 DAYS — prod rejected Apple_Inc./Leonardo_DiCaprio/Burger as
          // sparse off one transient error. Reject instead so wikiAPI's
          // retry/backoff engages and failed lookups stay uncached.
          // (`warnings` is common and benign — only `error` is fatal.)
          if (parsed && parsed.error) {
            const err = new Error(`wiki api error: ${parsed.error.code || 'unknown'}`);
            err.apiCode = parsed.error.code;
            err.retryAfterMs = parseRetryAfter(res.headers['retry-after']);
            return reject(err);
          }
          resolve(parsed);
        }
        catch (e) { reject(new Error('wiki non-json response')); }
      });
    });
    req.on('error', reject);
    // A socket that connects then stalls (no FIN, no data) never fires 'error',
    // so without this the Promise — and the user-facing navigate awaiting it —
    // hangs forever and the wikiAPI retry loop never engages. Destroying the
    // request surfaces an error so the retry/backoff loop can re-issue.
    req.setTimeout(WIKI_REQUEST_TIMEOUT_MS, () => {
      req.destroy(new Error('wiki request timeout'));
    });
    // req.setTimeout is an IDLE timer: a response that drips one byte every
    // few seconds never trips it and holds one of the WIKI_MAX_CONCURRENT
    // slots for good (four of those stop every Wikipedia call). This is the
    // hard deadline for the whole request.
    const hardTimer = setTimeout(() => req.destroy(new Error('wiki request deadline')), WIKI_REQUEST_TIMEOUT_MS * 2);
    req.on('close', () => clearTimeout(hardTimer));
  }).finally(() => {
    if (sentAt) perfSample('wikiRequestMs', Date.now() - sentAt);
    perfCount('wikiRequests');
    releaseWikiSlot();
  }));
}

// Retry transient failures with short exponential backoff. Critical: user-
// facing requests (navigate → resolveRedirect) are awaited synchronously, so
// we keep the total retry budget small — no more than ~1.5s — to protect p99.
// Background cache workers live behind a semaphore (cacheDestination) and
// their 429s don't stall any user path.
// API error codes that are deterministic verdicts about the REQUEST, not
// transient upstream conditions — retrying re-asks a question whose answer
// cannot change. Fail fast so callers get their catch immediately instead
// of after 3 attempts + ~750ms backoff.
const NON_RETRYABLE_API_CODES = new Set([
  'invalidtitle', 'badtitle', 'missingtitle', 'badvalue', 'unknown_action', 'nosuchpageid',
]);

async function wikiAPI(params, lang = DEFAULT_LANG, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try { return await wikiAPIOnce(params, lang); }
    catch (e) {
      lastErr = e;
      if (e.apiCode && NON_RETRYABLE_API_CODES.has(e.apiCode)) throw e;
      if (i < attempts - 1) {
        // Honor Retry-After when Wikipedia explicitly tells us how long to
        // wait (clamped to RETRY_AFTER_MAX_MS upstream). Otherwise fall back
        // to exponential backoff: 250ms → 500ms → 1s + jitter.
        const expBackoff = 250 * Math.pow(2, i) + Math.floor(Math.random() * 150);
        const delay = e.retryAfterMs != null ? Math.max(e.retryAfterMs, expBackoff) : expBackoff;
        await new Promise(r => setTimeout(r, delay));
      }
    }
  }
  throw lastErr;
}

async function getPageLinks(title, lang = DEFAULT_LANG) {
  const key = cacheKey(lang, title);
  const cached = cacheGet(linkCache, key);
  if (cached) { perfCount('linkCacheHit'); return cached; }
  perfCount('linkCacheMiss');
  return coalesceWiki(`links:${key}`, async () => {
    // Re-check cache inside the coalesced promise — a previous concurrent
    // caller may have populated it before we got the slot.
    const c2 = cacheGet(linkCache, key);
    if (c2) return c2;
    const links = new Set();
    const pending = new Map();
    let landed = null; // the page that answered: the target, for a redirect
    let plcontinue = null;
    let completed = false;
    try {
      do {
        // redirects=1: a redirect title answers with its target's links, not
        // the stub's single link. Link sets can hold redirect spellings
        // ("Cinema Of The United States").
        const params = { action: 'query', titles: title.replace(/ /g, '_'), redirects: '1', prop: 'links', pllimit: '500', plnamespace: '0' };
        if (plcontinue) params.plcontinue = plcontinue;
        const data = await wikiAPI(params, lang);
        const pages = data.query?.pages || {};
        for (const page of Object.values(pages)) {
          if (page.links) page.links.forEach(l => addWikiTitle(links, l.title, pending));
          landed = page.title;
        }
        plcontinue = data.continue?.plcontinue;
      } while (plcontinue);
      completed = true;
    } catch (e) {
      console.error('Error fetching links for', title, e.message);
    }
    finishWikiTitles(links, pending);
    // Only cache a complete set. A partial set (from mid-pagination error) would
    // silently hide a direct link to destination from distance checks forever.
    if (completed) {
      cacheSet(linkCache, key, links);
      // A case-variant redirect ("United states") answers for its page too, as
      // it did when both had one key. Not every redirect: each entry takes a
      // slot, and a cache near CACHE_MAX would then drop pages it could hold.
      const landedKey = cacheKey(lang, landed || title);
      if (landedKey !== key && normalizeArticle(landed) === normalizeArticle(title)) cacheSet(linkCache, landedKey, links);
    }
    return links;
  });
}

// A cached backlink set answers a call with `limit` when it holds every
// backlink, or when it was fetched with at least that limit. The cache key
// has no limit in it, and the cache used to answer any call: a 200-limit
// fetch (a hop2 sample, the pool generator's sparse check) then stood in for
// a later 2000-limit hop1. Dec 2026 prod: 33 destination builds got exactly
// 200 backlinks (Spain, Physics, Artificial_intelligence).
function backlinksCover(set, limit) {
  return !!set && (!set.truncated || set.fetchLimit >= limit);
}

async function getBacklinks(title, limit = 500, lang = DEFAULT_LANG) {
  const key = cacheKey(lang, title);
  const cached = cacheGet(backlinkCache, key);
  if (backlinksCover(cached, limit)) { perfCount('backlinkCacheHit'); return cached; }
  perfCount(cached ? 'backlinkCacheShort' : 'backlinkCacheMiss');
  // Note: limit is part of the coalesce key so a small-limit caller doesn't
  // accidentally piggyback on (and short-circuit) a larger fetch.
  return coalesceWiki(`backlinks:${key}:${limit}`, async () => {
    const c2 = cacheGet(backlinkCache, key);
    if (backlinksCover(c2, limit)) return c2;
    const links = new Set();
    const pending = new Map();
    let blcontinue = null;
    let completed = false;
    try {
      do {
        const params = { action: 'query', list: 'backlinks', bltitle: title.replace(/ /g, '_'), bllimit: String(Math.min(limit - links.size, 500)), blnamespace: '0' };
        if (blcontinue) params.blcontinue = blcontinue;
        const data = await wikiAPI(params, lang);
        if (data.query?.backlinks) data.query.backlinks.forEach(l => addWikiTitle(links, l.title, pending));
        blcontinue = data.continue?.blcontinue;
      } while (blcontinue && links.size < limit);
      completed = true;
      // Stopped at the limit with more left: the set is the first `limit`.
      links.fetchLimit = limit;
      links.truncated = !!blcontinue;
    } catch (e) {
      console.error('Error fetching backlinks for', title, e.message);
    }
    finishWikiTitles(links, pending);
    // Only cache on success — see getPageLinks for the same reasoning. Two
    // fetches with different limits can run at once (separate coalesce keys);
    // the smaller one must not replace a set that already covers it.
    if (completed && !backlinksCover(cacheGet(backlinkCache, key), limit)) cacheSet(backlinkCache, key, links);
    return links;
  });
}

// Robust backlink-count estimate for the sparse-destination guardrail and the
// word-box validation. Three things the old `getBacklinks(...).size` got wrong:
//   1. It returned an empty Set on a 429/fetch error, which read as 0 backlinks
//      — so a transient rate-limit wrongly rejected popular articles (Apple_Inc.,
//      Leonardo_DiCaprio) as "too sparse". This returns null on failure so
//      callers FAIL OPEN.
//   2. It counted backlinks to the raw title, missing redirects (e.g. a redirect
//      title has near-zero backlinks). This resolves the redirect first.
//   3. It could paginate. We only need "is it >= threshold?": a full first page
//      or a continue token already proves "not sparse" — one request, no walk.
// Cached for 7 days (backlink counts barely move) to cut API load.
const backlinkCountCache = new Map(); // lang|title -> { value: number, expires }
const BACKLINK_COUNT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
async function countBacklinks(title, threshold, lang = DEFAULT_LANG) {
  // Resolve to the page's CANONICAL stored title before counting (redirects=1):
  // list=backlinks needs the EXACT stored title and does not follow redirects.
  let resolved = title;
  try {
    const data = await wikiAPI({ action: 'query', titles: title.replace(/ /g, '_'), redirects: '1' }, lang);
    const page = Object.values(data.query?.pages || {})[0];
    if (page && page.missing === undefined && page.title) resolved = page.title;
  } catch (e) { /* fall back to the raw title */ }
  const key = cacheKey(lang, resolved);
  const cached = cacheGet(backlinkCountCache, key);
  if (cached !== undefined) return cached;
  try {
    const data = await wikiAPI({
      action: 'query', list: 'backlinks',
      bltitle: resolved.replace(/ /g, '_'),
      bllimit: String(Math.max(1, Math.min(threshold, 500))),
      blnamespace: '0',
    }, lang);
    const page = data.query?.backlinks || [];
    const hasMore = !!data.continue?.blcontinue;
    // A full page or a continue token → at least `threshold` exist.
    const count = (page.length >= threshold || hasMore) ? threshold : page.length;
    if (process.env.DEBUG_BACKLINKS) {
      logEvent('backlink_count', { title, resolved, lang, page: page.length, hasMore, count, threshold });
    }
    // Negative results get a SHORT TTL. A below-threshold count blocks the
    // article as a destination, so a wrong one (API hiccup that slipped past
    // the error checks, article that just got popular) must self-correct in
    // an hour — not lock the article out for a week. At-threshold results
    // keep the long TTL: popularity doesn't evaporate, and they're the hot
    // path (every game start re-checks its destination).
    const ttl = count < threshold ? 60 * 60 * 1000 : BACKLINK_COUNT_TTL_MS;
    cacheSet(backlinkCountCache, key, count, ttl);
    return count;
  } catch (e) {
    // invalidtitle/badtitle is a DEFINITIVE verdict — MediaWiki is saying
    // this title can never be a page (e.g. "../foo" passes our isValidArticle
    // but fails MediaWiki's title rules). Fail-open here would start a game
    // against a destination that cannot exist — unwinnable, checkWin can
    // never match. Return 0 so the guardrail rejects it, and cache it (the
    // verdict can't change). Everything else stays fail-open: a transient
    // fetch failure must never block a legitimate article.
    if (e.apiCode === 'invalidtitle' || e.apiCode === 'badtitle') {
      cacheSet(backlinkCountCache, key, 0, BACKLINK_COUNT_TTL_MS);
      return 0;
    }
    console.error('countBacklinks failed for', title, '->', resolved, e.message);
    return null; // fail open — don't reject an article because we couldn't count
  }
}

// Fetch titles of all redirects that point AT the given page. Wikipedia's
// `prop=links` returns raw link targets from wikitext, so an article that
// contains `[[lunar landing]]` gives us "lunar landing" — not the canonical
// "moon landing". We expand the destination into an alias set at cache time
// so distance checks still match when a link goes through a redirect.
async function getRedirectsTo(title, lang = DEFAULT_LANG) {
  const key = cacheKey(lang, title);
  const cached = cacheGet(aliasCache, key);
  if (cached) return cached;
  return coalesceWiki(`aliases:${key}`, async () => {
    const c2 = cacheGet(aliasCache, key);
    if (c2) return c2;
    const aliases = new Set();
    let rdcontinue = null;
    let completed = false;
    try {
      do {
        const params = {
          action: 'query',
          titles: title.replace(/ /g, '_'),
          prop: 'redirects',
          rdlimit: '500',
          rdnamespace: '0',
        };
        if (rdcontinue) params.rdcontinue = rdcontinue;
        const data = await wikiAPI(params, lang);
        const pages = data.query?.pages || {};
        for (const page of Object.values(pages)) {
          if (page.redirects) {
            for (const r of page.redirects) aliases.add(normalizeArticle(r.title));
          }
        }
        rdcontinue = data.continue?.rdcontinue;
      } while (rdcontinue);
      completed = true;
    } catch (e) {
      console.error('Error fetching redirects for', title, e.message);
    }
    // Only cache complete results — partial alias sets would let distance
    // checks miss redirects forever.
    // Callers that treat the set as exhaustive (the classic win check) need to
    // know a mid-pagination failure left it partial.
    aliases.complete = completed;
    if (completed) cacheSet(aliasCache, key, aliases);
    return aliases;
  });
}

// Token bucket for computeDistance's background live verification (outlink
// fetches beyond the cached hop sets): VERIFY_FETCHES_PER_MIN server-wide,
// at most VERIFY_BURST at once.
// Dec 2026: 120/min with a burst of 120 → 45/min with a burst of 20. Dec 13
// prod: Wikipedia sent 429s in 14% of 10-minute windows, all at 1,000-1,600
// requests per window, and in the 6 busiest windows background getPageLinks
// (mostly this verification) was 790-1,160 requests, against 3-5 destination
// builds. At 45/min verification sends at most 450 per window. The burst
// covers one full check (20 fetches) but not a wave of navigates: a burst of
// 120 could queue 100+ fetches at once, ahead of destination builds. Past
// the budget a check is skipped, never queued, so the badge falls back to its
// estimate (4/5/6) and no player waits on it.
const VERIFY_FETCHES_PER_MIN = 45;
const VERIFY_BURST = 20;
const verifyBucket = { tokens: VERIFY_BURST, last: Date.now() };
function takeVerifyBudget(want) {
  const now = Date.now();
  verifyBucket.tokens = Math.min(VERIFY_BURST, verifyBucket.tokens + Math.max(0, now - verifyBucket.last) * VERIFY_FETCHES_PER_MIN / 60000);
  verifyBucket.last = now;
  const n = Math.max(0, Math.min(want, Math.floor(verifyBucket.tokens)));
  verifyBucket.tokens -= n;
  if (n < want) perfCount('verifySkipped');
  return n;
}

async function computeDistance(currentArticle, destination, destData, lang = DEFAULT_LANG, pick = null) {
  const currentNorm = normalizeArticle(currentArticle);
  const destNorm = normalizeArticle(destination);

  // Aliases = canonical title + all redirects to it. Older destData (from
  // games started before this field existed) falls back to just the canonical.
  const aliases = destData?.aliases || new Set([destNorm]);

  if (aliases.has(currentNorm)) return 0;

  // Get outgoing links from current page
  const outLinks = pick?.links || await getPageLinks(currentArticle, lang);

  // Distance 1: current page links to destination directly OR via any redirect
  // that resolves to destination. This catches `[[lunar landing]]` when the
  // destination is "Moon landing".
  for (const alias of aliases) {
    if (outLinks.has(alias)) return 1;
  }

  // Distance 2: current -> X -> destination
  // Check if any outgoing link is in the 1-hop backlinks set
  for (const link of outLinks) {
    if (destData.hop1.has(link)) return 2;
  }

  // Distance 3: current -> X -> Y -> destination
  // First check pre-cached hop2 set (fast, covers most cases)
  for (const link of outLinks) {
    if (destData.hop2.has(link)) return 3;
  }

  // hop2 cache is sampled so may miss paths. Do a live verification:
  // Check outgoing links' outgoing links against hop1 (destination's backlinks).
  // Use cached links when available (free), only fetch uncached ones.
  // Check every already-cached link first, then fetch up to 20 uncached ones.
  const titlesOf = wikiTitlesOf(outLinks);
  for (const link of outLinks) {
    for (const title of titlesOf(link)) {
      const entry = linkCache.get(cacheKey(lang, title));
      if (!entry) continue;
      for (const l of entry.value) {
        if (destData.hop1.has(l)) return 3;
      }
    }
  }

  // The fetch list is real titles (see addWikiTitle): a set member is a
  // lower-case key, and fetched as a title it named a different page. Random,
  // too: the old list was the first 20 uncached links in Wikipedia's
  // alphabetical order, so every check from an article started in the same
  // A-to-B corner. Later checks still reach new links: cached ones are
  // filtered out, and the draw is from the whole set.
  const uncached = sampleWikiTitles(outLinks, 20, (k, title) => !linkCache.has(cacheKey(lang, title)));

  // Fetch up to 20 uncached in parallel batches, as background work unless the
  // caller hands over a budget (pick.left, shared across its calls) that
  // still has room. Only the marathon pick does: the player waits on it with
  // the round clock running, and when no hop set settles a candidate these
  // fetches are its critical path. Stubbed, 12 outlinks behind 30 queued
  // fetches: 4.6s as background, 1.8s inside the budget
  // (scripts/testWikiPriority.js 1d). The budget bounds what one pick puts in
  // the high class, where each batch of 10 sits FIFO ahead of other players'
  // click checks: the pick scans every warmed candidate until a 2-hop, and
  // each one left unsettled would fetch up to 20 more outlinks here. Past the
  // budget it takes the estimate below. It used to go on as background, up to
  // 20 fetches per candidate, with the player waiting and the clock running.
  // Background verification draws on a server-wide budget. It was the bulk of
  // Wikipedia traffic in a 30-player load test (two thirds of requests) and
  // what tripped the rate limit; past the budget the badge falls back to the
  // estimate below (4/5/6) instead of a proven 3.
  const toFetch = uncached.slice(0, pick ? Math.max(0, pick.left) : takeVerifyBudget(uncached.length));
  if (pick) pick.left -= toFetch.length;
  for (let i = 0; i < toFetch.length; i += 10) {
    const batch = toFetch.slice(i, i + 10);
    const fetchBatch = () => Promise.all(
      batch.map(article => getPageLinks(article, lang).catch(() => new Set()))
    );
    const results = await (pick ? fetchBatch() : inWikiBackground(fetchBatch));
    for (const middleLinks of results) {
      for (const link of middleLinks) {
        if (destData.hop1.has(link)) return 3;
      }
    }
  }

  // No proven 3-hop path found — genuinely far
  if (outLinks.size > 200) return 4;
  if (outLinks.size > 50) return 5;
  return 6;
}

// Pre-cache destination data when game starts
// Builds two sets:
//   hop1: articles that link directly to destination (1 hop away)
//   hop2: articles that link to a hop1 article (2 hops away)
// This makes distance checks 0-3 instant and 100% accurate (within cache limits)
// Cap how many destinations we cache at once. Each destination fires ~15
// backlink requests over its hop2 sample; unbounded concurrency (10+ games
// starting simultaneously) reliably trips Wikipedia's rate limiter. With 2
// in flight, peak is ~30 concurrent requests — well under the threshold.
const CACHE_DEST_CONCURRENCY = 2;
// Marathon warm-up (bulk) may hold only one of the two slots and queues
// behind every non-bulk caller, so a classic, tri or daily start always has
// a slot within one destination build instead of waiting out a marathon
// room's whole candidate list.
const CACHE_DEST_BULK_MAX = 1;
let cacheDestInflight = 0;
let cacheDestBulkInflight = 0;
const cacheDestQueue = []; // waiters: { bulk, grant }
function cacheSlotFree(bulk) {
  return cacheDestInflight < CACHE_DEST_CONCURRENCY && (!bulk || cacheDestBulkInflight < CACHE_DEST_BULK_MAX);
}
// `waiter.bulk` may be cleared while it queues (a real game joined it).
function acquireCacheSlot(waiter = { bulk: false }) {
  return new Promise(resolve => {
    waiter.grant = () => {
      cacheDestInflight++;
      if (waiter.bulk) { waiter.heldBulk = true; cacheDestBulkInflight++; }
      resolve();
    };
    if (cacheSlotFree(waiter.bulk)) waiter.grant();
    else cacheDestQueue.push(waiter);
  });
}
function releaseCacheSlot(waiter) {
  cacheDestInflight--;
  if (waiter?.heldBulk) cacheDestBulkInflight--;
  // Non-bulk waiters first (arrival order), then bulk if a bulk slot is free.
  if (!cacheDestQueue.length) return;
  let i = cacheDestQueue.findIndex(w => !w.bulk);
  if (i < 0) i = 0; // only bulk waiters
  if (cacheSlotFree(cacheDestQueue[i].bulk)) cacheDestQueue.splice(i, 1)[0].grant();
}

// Coalesce the entire cacheDestination pipeline. Without this, two games
// targeting the same destination launch two full pipelines (each: aliases
// + hop1 + 30 hop2 sample fetches + distance Map building). The inner wiki
// fetches dedupe via coalesceWiki, but the hop2 sampling + Set assembly
// still runs twice. With this map, the second caller awaits the first.
const cacheDestInFlight = new Map(); // lang|destination -> { promise: Promise<destData>, waiter, ctx }

async function cacheDestination(destination, lang = DEFAULT_LANG) {
  const key = cacheKey(lang, destination);
  const bulk = isBulk(wikiPriority.getStore());
  const existing = cacheDestInFlight.get(key);
  if (existing) {
    // A real game wants a destination a marathon room is warming in bulk:
    // move it up to background, in the slot queue and the request queue.
    if (!bulk && existing.waiter.bulk) {
      existing.waiter.bulk = false;
      existing.ctx.bulk = false;
      scheduleWikiPump(); // its queued requests may start now
      if (cacheDestQueue.includes(existing.waiter) && cacheSlotFree(false)) {
        cacheDestQueue.splice(cacheDestQueue.indexOf(existing.waiter), 1);
        existing.waiter.grant();
      }
    }
    return existing.promise;
  }
  const waiter = { bulk };
  // Its own context object, so the promotion above reaches its requests.
  const ctx = { high: !!wikiPriority.getStore()?.high, bulk };
  const promise = wikiPriority.run(ctx, async () => {
    await acquireCacheSlot(waiter);
    try { return await cacheDestinationInner(destination, lang); }
    finally { releaseCacheSlot(waiter); }
  }).finally(() => cacheDestInFlight.delete(key));
  cacheDestInFlight.set(key, { promise, waiter, ctx });
  return promise;
}

async function cacheDestinationInner(destination, lang = DEFAULT_LANG) {
  console.log(`[cache:${lang}] Building distance cache for: ${destination}`);
  const start = Date.now();

  // Aliases: normalized destination + every redirect title pointing at it.
  // Distance 1 check matches any of these against outLinks (that's the main
  // win — catches `[[lunar landing]]` linking to a destination of "Moon
  // landing"). We deliberately do NOT fetch backlinks for every alias: a
  // popular page can have 60+ redirects and that's 60+ extra API calls per
  // game start, which trips Wikipedia's rate limit and makes hop2 fail.
  const destNorm = normalizeArticle(destination);
  const aliases = await getRedirectsTo(destination, lang);
  aliases.add(destNorm);
  console.log(`[cache:${lang}] aliases: ${aliases.size} (including ${destNorm})`);

  // hop1: direct backlinks to destination.
  const hop1 = await getBacklinks(destination, 2000, lang);
  // getBacklinks hands back a partial (often empty) Set when its fetch failed,
  // and only caches a complete one. Taking that as hop1 made every article
  // look 4+ hops away for the whole game: HUD arrows, closest-hops on the
  // daily board, marathon tiers and scores. Fail instead; callers leave the
  // badge off (classic) or retry the candidate (marathon). The cached set
  // must cover the 2000 limit: a smaller cached fetch is not this one.
  if (!backlinksCover(cacheGet(backlinkCache, cacheKey(lang, destination)), 2000)) {
    throw new Error(`backlinks unavailable for ${destination}`);
  }
  console.log(`[cache:${lang}] hop1: ${hop1.size} backlinks to ${destination}`);

  // hop2: backlinks to the hop1 articles. Fetching ALL hop1 backlinks would
  // be too many API calls, so we sample. Previous knobs: 50 sample × 4 batch
  // tripped rate limits when 10 games started in a burst. Trimmed to 30 × 2
  // to halve peak QPS per destination while still giving distance-3 coverage.
  // Real titles (see addWikiTitle): list=backlinks needs the exact title, and
  // a lower-case key got 0 backlinks. The destination's own redirects are
  // skipped: hop1 lists them (a redirect "links" to its target), and their own
  // backlinks add little.
  const HOP1_SAMPLE_SIZE = 30;
  const hop1Sample = sampleWikiTitles(hop1, HOP1_SAMPLE_SIZE, k => !aliases.has(k));
  perfCount('destBuilds');

  const hop2 = new Set();
  const HOP2_BATCH = 2;
  for (let i = 0; i < hop1Sample.length; i += HOP2_BATCH) {
    const batch = hop1Sample.slice(i, i + HOP2_BATCH);
    const results = await Promise.all(
      batch.map(article => getBacklinks(article, 200, lang).catch(() => new Set()))
    );
    for (const backlinks of results) {
      for (const link of backlinks) {
        hop2.add(link);
      }
    }
  }
  // Remove hop1 articles from hop2 (they're already closer)
  for (const link of hop1) hop2.delete(link);

  const elapsed = ((Date.now() - start) / 1000).toFixed(1);
  console.log(`[cache:${lang}] hop2: ${hop2.size} articles (sampled ${hop1Sample.length} hop1 nodes) in ${elapsed}s`);

  return { hop1, hop2, aliases };
}

// ─── SSE helpers ───
function sendSSE(playerId, data) {
  const player = players.get(playerId);
  if (!player || !player.res || player.res.writableEnded) return;
  try {
    player.res.write(`data: ${JSON.stringify(data)}\n\n`);
  } catch (e) {
    console.error('SSE write error for', playerId, e.message);
  }
}

function broadcastToRoom(roomCode, msg) {
  const room = rooms.get(roomCode);
  if (!room) return;
  // Remember the round's start and end so a player whose connection dropped
  // across them gets them again on reconnect (see the /events rebind). The
  // rebind used to send `connected` and nothing else: a player who missed
  // game_over stayed on the game screen, and their next click was refused.
  if (msg.type === 'game_start') { room.lastGameStart = msg; room.lastGameOver = null; }
  else if (msg.type === 'game_over') room.lastGameOver = msg;
  else if (msg.type === 'returned_to_lobby') { room.lastGameStart = null; room.lastGameOver = null; }
  for (const [pid] of room.players) {
    sendSSE(pid, msg);
  }
}

// ─── Marathon scoring ───
// Pure scoring functions used by marathon mode. Kept separate from mutable
// room state so they can be unit-tested and reasoned about in isolation.
//
// The tier constants below encode the difficulty scale players see:
//   2-hop = easiest (min enforced — 1-hop targets are filtered at generation
//           time so everyone can't just race to the same obvious link)
//   3-hop = medium
//   4+hop = hardest tier (capped — 5+ hop targets take too long to clear
//           inside the time budget)
const MARATHON_TIER_POINTS = { 2: 25, 3: 45, 4: 80 };
const MARATHON_CLICK_COST = 1;
const MARATHON_SKIP_COST = 5;
// Completion bonuses reward breadth of play — attempt lots of targets, not
// just cherry-pick the hardest. Tiers chosen so a speedrunner playing mostly
// 2-hop targets stays within ~10% of a mixed-strategy player.
const MARATHON_COMPLETION_BONUSES = [
  { threshold: 15, bonus: 100 },
  { threshold: 10, bonus: 60 },
  { threshold: 5,  bonus: 30 },
];
// Round durations (ms) the client may request.
const MARATHON_DURATIONS_MS = { '3m': 180000, '5m': 300000, '8m': 480000, '12m': 720000 };
// Hard cap on how long the round clock may be deferred while the first target
// warms (degraded 429 path, see startMarathonClock). Past this the clock starts
// regardless, so a room can never hang waiting on a candidate that never warms.
const MARATHON_WARM_HARD_CAP_MS = 30000;

function marathonBasePoints(hops) {
  // Clamp hops into the tier table: anything 4+ maps to the 4-tier reward.
  const tier = hops <= 2 ? 2 : hops === 3 ? 3 : 4;
  return MARATHON_TIER_POINTS[tier];
}

function marathonCompletionBonus(completedCount) {
  for (const { threshold, bonus } of MARATHON_COMPLETION_BONUSES) {
    if (completedCount >= threshold) return bonus;
  }
  return 0;
}

// Compute a player's final marathon score. `events` is an ordered log of
// per-target outcomes: { kind: 'hit'|'skip', hops?, clicks?, skipCost? }.
// Returning a breakdown (not just a number) so the end-of-round UI can show
// "raw points − clicks − skips + bonus" without re-deriving the pieces.
function computeMarathonScore(events) {
  let raw = 0, clicks = 0, skips = 0, completed = 0;
  for (const ev of events) {
    if (ev.kind === 'hit') {
      raw += marathonBasePoints(ev.hops);
      clicks += ev.clicks || 0;
      completed += 1;
    } else if (ev.kind === 'skip') {
      skips += MARATHON_SKIP_COST;
    }
  }
  const bonus = marathonCompletionBonus(completed);
  const total = raw - clicks * MARATHON_CLICK_COST - skips + bonus;
  return { raw, clicks, skips, completed, bonus, total };
}

// ─── Marathon target generator ───
// A marathon round presents one target at a time. Each target must be at
// least 2 hops from the player's *current* article (enforced at pick time,
// not generation time — the current article changes as the player navigates).
//
// Room-level marathon state (attached to room.marathon):
//   startArticle  shared start for all players
//   duration      ms until round ends
//   endsAt        Date.now() + duration, for client countdown
//   candidates    Map<normalizedTitle, { title, data }> pre-warmed pool
//   timerId       setTimeout handle for the end-of-round broadcast
//
// Per-player marathon state (on rp.marathonState):
//   currentTarget  { title, hops, score, shownAtStep } | null — what they're
//                  currently hunting. Null means "waiting for next target".
//   events         ordered list of hit/skip events for end-of-round scoring
//   usedTitles     Set<normalized> titles this player has already been shown
//                  (so no repeats even in a 12-minute round)

// ─── Marathon stock ───
// Prepared targets, shared by all marathon rooms. Preparing one takes ~35
// Wikipedia requests, and every round used to prepare its own and throw them
// away: ~12 targets, ~400 requests for a 5-minute round, the first ~200 of
// them within half a minute (Wikipedia allows 200 a minute, see
// WIKI_LIMIT_PER_MIN). A round now takes its targets from here, and the stock
// is filled and renewed one target at a time, as bulk.
//   targets: Map<cacheKey, { title, data, at, rooms }>; rooms = how many rooms
//   have shown it. Rounds take the least shown first, so someone who plays
//   round after round meets new targets until the stock runs out.
const MARATHON_STOCK_SIZE = 40; // a 12-minute round takes up to 40
// A target is worn after this many rooms, or a day (as old as the other
// caches may get). A worn one stays in use until its replacement is ready, so
// however many rounds start, the stock never shrinks: targets repeat more.
const MARATHON_STOCK_ROOMS = 3;
const marathonStocks = new Map(); // lang -> { targets, filling }
function marathonStock(lang) {
  if (!marathonStocks.has(lang)) marathonStocks.set(lang, { targets: new Map(), filling: false });
  return marathonStocks.get(lang);
}
function wornMarathonTarget(stock) {
  let worst = null;
  for (const [key, t] of stock.targets) {
    if (t.rooms < MARATHON_STOCK_ROOMS && Date.now() - t.at < CACHE_TTL_MS) continue;
    if (!worst || t.rooms > worst.t.rooms) worst = { key, t };
  }
  return worst;
}
function stockMarathonTarget(lang, title, data) {
  const stock = marathonStock(lang);
  const key = cacheKey(lang, title);
  if (stock.targets.has(key)) return;
  if (stock.targets.size >= MARATHON_STOCK_SIZE) {
    const worn = wornMarathonTarget(stock);
    if (!worn) return;
    stock.targets.delete(worn.key);
  }
  stock.targets.set(key, { title, data, at: Date.now(), rooms: 0 });
}
// The titles a marathon may use: the destinations of the puzzle pool, which
// are curated (reasonable backlink counts), in random order.
function marathonTitles(lang) {
  const titles = new Map();
  for (const pair of puzzlePools[lang]?.pairs || []) titles.set(normalizeArticle(pair.destination), pair.destination);
  const out = [...titles.values()];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
// Fill the stock, then replace what is worn. Off unless startMarathonStock
// ran: tests, scripts and a laptop have no players to prepare for.
let marathonStockOn = false;
let marathonStockRetryMs = 60 * 1000;
async function fillMarathonStock(lang) {
  const stock = marathonStock(lang);
  if (!marathonStockOn || stock.filling) return;
  stock.filling = true;
  try {
    while (marathonStockOn && (stock.targets.size < MARATHON_STOCK_SIZE || wornMarathonTarget(stock))) {
      const title = marathonTitles(lang).find(t => !stock.targets.has(cacheKey(lang, t)));
      if (!title) return; // every title is in stock
      try {
        stockMarathonTarget(lang, title, await inWikiBulk(() => cacheDestination(title, lang)));
        perfCount('marathonStocked');
      } catch (e) {
        console.error('Marathon stock fail for', title, e.message);
        await new Promise(r => setTimeout(r, marathonStockRetryMs).unref?.());
      }
    }
  } finally {
    stock.filling = false;
  }
}
const MARATHON_STOCK_FIRST_MS = 30 * 1000;       // after boot: the players who reconnect go first
const MARATHON_STOCK_CHECK_MS = 10 * 60 * 1000;  // finds the ones that got a day old
function startMarathonStock() {
  marathonStockOn = true;
  const fill = () => {
    for (const lang of Object.keys(puzzlePools)) {
      if (puzzlePools[lang].pairs.length) fillMarathonStock(lang).catch(e => console.error('Marathon stock error:', e.message));
    }
  };
  setTimeout(fill, MARATHON_STOCK_FIRST_MS).unref();
  setInterval(fill, MARATHON_STOCK_CHECK_MS).unref();
}

// Clear both marathon timers: the end-of-round timer and (if armed) the
// deferred-clock fallback. Used everywhere a marathon is torn down so a pending
// fallback can't fire against a finished or deleted room.
function clearMarathonTimers(marathon) {
  if (!marathon) return;
  if (marathon.timerId) { clearTimeout(marathon.timerId); marathon.timerId = null; }
  if (marathon.clockFallbackId) { clearTimeout(marathon.clockFallbackId); marathon.clockFallbackId = null; }
}

// Start the marathon round clock exactly once and arm the end-of-round timer.
// Common path: called at game_start with the deadline already in marathon.endsAt.
// Deferred path (warming outran the pre-warm cap): called when the first real
// target is delivered (or the hard-cap fallback fires) with reanchor:true to set
// a full-duration deadline from now, and broadcast:true to correct the clients
// that started on a frozen placeholder.
function startMarathonClock(room, roomCode, { reanchor = false, broadcast = false } = {}) {
  const m = room.marathon;
  if (!m || m.timerStarted) return;
  m.timerStarted = true;
  if (m.clockFallbackId) { clearTimeout(m.clockFallbackId); m.clockFallbackId = null; }
  if (reanchor) m.endsAt = Date.now() + m.duration;
  const remaining = Math.max(0, m.endsAt - Date.now());
  m.timerId = setTimeout(() => {
    endMarathonForRoom(room, roomCode).catch(e =>
      console.error('Marathon end error:', e.message));
  }, remaining);
  // `now` lets the client measure the remaining time instead of comparing
  // our clock with its own (a device 40s fast showed 0:00 with 40s to go).
  if (broadcast) broadcastToRoom(roomCode, { type: 'marathon_clock_start', endsAt: m.endsAt, now: Date.now() });
}

async function startMarathonForRoom(room, roomCode) {
  // A fresh round replaces room.marathon below — clear any timers still armed
  // from a prior round (incl. a deferred-clock fallback) so an orphaned timer
  // can't fire against and hijack the new round.
  clearMarathonTimers(room.marathon);
  const lang = room.lang || DEFAULT_LANG;
  const durKey = room.marathonDurationKey || '5m';
  const duration = MARATHON_DURATIONS_MS[durKey] || MARATHON_DURATIONS_MS['5m'];

  const pool = puzzlePools[lang] || { pairs: [], hubs: new Set() };
  const hubsArr = [...(pool.hubs || new Set())];
  // Start from a hub — guarantees reasonable outbound connectivity so no
  // player is stuck in a dead-end at t=0.
  const startArticle = hubsArr.length
    ? hubsArr[Math.floor(Math.random() * hubsArr.length)]
    : 'Wikipedia';
  const startNorm = normalizeArticle(startArticle);

  // Every shown target (hit OR skipped) is consumed, and a fast/skip-happy
  // player on a long round can burn through 20, so a longer round may use
  // more. Past that, pickMarathonTarget's exhaustion guard recycles them
  // rather than dead-ending.
  const targetCap = { '3m': 16, '5m': 22, '8m': 30, '12m': 40 }[durKey] || 22;

  const marathon = {
    startArticle,
    duration,
    durationKey: durKey,
    endsAt: Date.now() + duration,
    candidates: new Map(),
    targetCap,
    shown: new Set(),      // targets this room has shown (see noteMarathonShown)
    // What to prepare when the stock has nothing new for this round.
    toBuild: marathonTitles(lang).filter(t => normalizeArticle(t) !== startNorm),
    timerId: null,
    timerStarted: false,   // round clock not yet armed (see startMarathonClock)
    clockFallbackId: null, // hard-cap timer for the deferred-clock path
  };
  room.marathon = marathon;

  for (const [, p] of room.players) {
    Object.assign(p, {
      path: [startArticle],
      steps: [stepRecord()],
      finished: false,
      visited: [],
      distances: [],
      marathonState: {
        currentTarget: null,
        events: [],
        usedTitles: new Set(),
      },
    });
  }

  // Take the first targets from the stock: no wait, no requests.
  while (marathonSpareTargets(marathon, room) < MARATHON_WARM_AHEAD && takeFromStock(marathon, lang));
  if (!marathon.candidates.size) {
    // Empty stock (the first minute after a deploy). Prepare one target and
    // wait up to 4 s for it: it takes 3-10 s, and when Wikipedia rate-limited,
    // waiting it out took 15-30s, perceived as "Start does nothing". If it
    // isn't ready the client polls, and the round clock waits (see below). It
    // used to prepare five side by side, ~175 requests, nearly a whole
    // minute's limit, and none was ready sooner. The rest follow in
    // supplyMarathonTargets.
    await within(buildMarathonTarget(marathon, lang).catch(() => {}), 4000);
    // Restarted, ended or abandoned meanwhile: a new round has its own start.
    if (room.marathon !== marathon || !room.started || rooms.get(roomCode) !== room) return;
  }

  // Anchor the round deadline now — AFTER the pre-warm wait. If a candidate
  // actually warmed during the race, the first target lands on arrival, so start
  // the clock at game_start as before. If none warmed in time (a 429 storm outran
  // the 4s cap), DEFER the clock until the first real target is delivered —
  // otherwise warming burns round time with the player stuck on "warming up…".
  // clockPending tells the client to show a full, frozen clock until then.
  const warmReady = [...marathon.candidates.values()].some(e => e.data);
  marathon.endsAt = Date.now() + duration;

  broadcastToRoom(roomCode, {
    type: 'game_start',
    mode: 'marathon',
    origin: startArticle,
    duration,
    endsAt: marathon.endsAt,
    now: Date.now(), // so the client counts down from `duration`, not from our clock vs its own
    clockPending: !warmReady,
    lang,
  });
  logEvent('game_started', {
    roomCode, mode: 'marathon', lang,
    singlePlayer: !!room.singlePlayer,
    playerCount: room.players.size,
    durationKey: durKey,
    origin: startArticle,
  });
  recordRoomEvent(room, roomCode, 'game_started', { mirror: true, lang, mode: 'marathon', meta: { durationKey: durKey, ...gameFlags(room) } });

  if (warmReady) {
    startMarathonClock(room, roomCode); // common path — identical timing to before
  } else {
    // Degraded path: arm a hard fallback so the round still starts/ends even if
    // no candidate ever warms; the first delivered target starts it sooner.
    marathon.clockFallbackId = setTimeout(
      () => startMarathonClock(room, roomCode, { reanchor: true, broadcast: true }),
      MARATHON_WARM_HARD_CAP_MS,
    );
  }

  // Seed every player's initial state with a player_progress broadcast so
  // peers can render the pill bar from the moment the game opens, before
  // anyone has navigated. Steps=1 because path[0] is the start article.
  for (const [pid, p] of room.players) {
    broadcastToRoom(roomCode, {
      type: 'player_progress',
      playerId: pid,
      name: p.name,
      color: p.color,
      steps: 1,
      currentArticle: startArticle,
      visited: 0,
      mode: 'marathon',
      target: null,  // no target assigned yet — players request via mk_request_next
    });
  }

  // More targets as these get used.
  inWikiBackground(() => supplyMarathonTargets(room, roomCode, marathon, lang))
    .catch(e => console.error('Marathon supply error:', e.message));
}

// How many prepared-or-in-preparation targets each player should have in
// reserve. Preparing one takes ~35 Wikipedia requests (5-10s healthy), and a
// quick player clears a target in ~20s, so 6 ahead never runs dry. The pick
// prefers the closest target it is offered, so handing a round its whole
// share at once would also make it easier.
const MARATHON_WARM_AHEAD = 6;
function marathonSpareTargets(marathon, room, readyOnly = false) {
  let spare = Infinity;
  for (const [, p] of room.players) {
    const used = p.marathonState?.usedTitles || new Set();
    let n = 0;
    for (const [key, e] of marathon.candidates) if ((e.data || (e.warming && !readyOnly)) && !used.has(key)) n++;
    spare = Math.min(spare, n);
  }
  return spare === Infinity ? 0 : spare;
}

// Give the round one target from the stock: the least shown that it doesn't
// have yet, at random among equals. False when there is none.
function takeFromStock(marathon, lang) {
  const startNorm = normalizeArticle(marathon.startArticle);
  let best = null, ties = 0;
  for (const t of marathonStock(lang).targets.values()) {
    const norm = normalizeArticle(t.title);
    if (norm === startNorm || marathon.candidates.has(norm)) continue;
    if (!best || t.rooms < best.rooms) { best = t; ties = 1; }
    else if (t.rooms === best.rooms && Math.random() * ++ties < 1) best = t;
  }
  if (!best) return false;
  marathon.candidates.set(normalizeArticle(best.title), { title: best.title, data: best.data });
  perfCount('marathonFromStock');
  return true;
}

// Prepare one new target for the round; the stock keeps it for later rounds.
// `warming` counts it as a spare target while in flight.
async function buildMarathonTarget(marathon, lang, onTitle) {
  let title;
  do title = marathon.toBuild.shift(); while (title && marathon.candidates.has(normalizeArticle(title)));
  if (!title) return;
  onTitle?.(title);
  const key = normalizeArticle(title);
  const entry = { title, data: null, warming: true };
  marathon.candidates.set(key, entry);
  try {
    entry.data = await cacheDestination(title, lang);
    perfCount('marathonBuilt');
    stockMarathonTarget(lang, title, entry.data);
  } catch (e) {
    // Backlinks unavailable (429s). Last in line for another try: the round
    // has minutes left and the storm usually doesn't.
    console.error('Marathon cache fail for', title, e.message);
    if (marathon.candidates.get(key) === entry) marathon.candidates.delete(key);
    marathon.toBuild.push(title);
    throw e;
  } finally {
    entry.warming = false;
  }
}

// Builds in a row that may fail before the round makes do with what it has
// and what comes into stock.
const MARATHON_BUILD_FAILS = 6;
async function supplyMarathonTargets(room, roomCode, marathon, lang) {
  // Stop once this round is over: ended, replaced by a new round, or the
  // room deleted. Deleting an empty room never cleared room.started, so the
  // warm-up used to keep going for every candidate (and three retry passes)
  // after the last player left: ~200 requests a minute for several minutes.
  const alive = () => room.marathon === marathon && room.started && room.mode === 'marathon'
    && room.players.size > 0 && rooms.get(roomCode) === room;
  const tick = () => new Promise(r => setTimeout(r, 1000)); // supply tick
  let missesSeen = 0, fails = 0, retryAt = 0;
  let bulkTitle = null; // what is being prepared as bulk
  let building = false;
  while (alive() && (building || marathon.candidates.size < marathon.targetCap)) {
    // A pick that found nothing (every spare is one link from where the
    // player stands) needs more targets whatever the count says.
    const missed = (marathon.pickMisses || 0) > missesSeen;
    missesSeen = marathon.pickMisses || 0;
    if (marathonSpareTargets(marathon, room) >= MARATHON_WARM_AHEAD && !missed) { await tick(); continue; }
    if (marathon.candidates.size < marathon.targetCap && takeFromStock(marathon, lang)) { marathon.dry = false; continue; }
    // Nothing new in stock: prepare one here, one at a time. Bulk can wait
    // for a quiet minute; a player about to run out can't.
    const short = missed || marathonSpareTargets(marathon, room, true) < 2;
    if (building) {
      if (short && bulkTitle) { cacheDestination(bulkTitle, lang).catch(() => {}); bulkTitle = null; }
    } else if (Date.now() >= retryAt && marathon.toBuild.length && fails < MARATHON_BUILD_FAILS) {
      const build = () => buildMarathonTarget(marathon, lang, title => { bulkTitle = short ? null : title; });
      building = true;
      (short ? build() : inWikiBulk(build))
        .then(() => { fails = 0; }, () => { retryAt = Date.now() + 5000 * Math.min(++fails, 3); })
        .finally(() => { building = false; });
    }
    marathon.dry = !building && (!marathon.toBuild.length || fails >= MARATHON_BUILD_FAILS);
    await tick();
  }
  marathon.dry = true; // it has all it may use: see pickMarathonTarget
}

// A room showed a target for the first time: that wears it.
function noteMarathonShown(marathon, title, lang) {
  const key = cacheKey(lang, title);
  if (!marathon.shown || marathon.shown.has(key)) return;
  marathon.shown.add(key);
  const t = marathonStock(lang).targets.get(key);
  if (t && ++t.rooms >= MARATHON_STOCK_ROOMS) fillMarathonStock(lang).catch(() => {});
}

// Pick the next target for a player. Walks the room's candidate list in
// insertion order (random: see takeFromStock) and returns the closest one that
// is ≥2 hops from the player's current article AND has its hop sets ready.
// Returns null when no candidate is ready — caller should retry shortly.
async function pickMarathonTarget(room, rp, currentArticle, until = Date.now() + CLICK_DEADLINE_MS) {
  const lang = room.lang || DEFAULT_LANG;
  const marathon = room.marathon; // a restart can replace it while we wait
  if (!marathon) return null;
  const usedTitles = rp.marathonState.usedTitles;
  const currentNorm = normalizeArticle(currentArticle);

  // Bias toward easier (closer) targets while still producing variety:
  //   - Scan ALL eligible warmed candidates (MARATHON_WARM_AHEAD or so)
  //   - Short-circuit on a 2-hop find (can't get easier than the floor)
  //   - Otherwise pick the lowest-hop entry; ties broken by insertion order
  //     (random: see takeFromStock)
  // Previous version capped the scan at 4, which could miss closer 2-hops
  // sitting later in the candidates Map and skew picks toward higher hops.
  // The first scan uses the hop sets and cached links only, so it stays
  // sub-millisecond per candidate. Only if that leaves every candidate at an
  // estimate (4+) does a second scan verify live, at the pick's player
  // priority, with one candidate's worth of fetches (20) for all of them. It
  // used to verify the first unsettled candidate even with a proven 2 or 3
  // right behind it: the same pick for 20 requests more, most of what a
  // running marathon sent (Dec 2026).
  //
  // The article's links are fetched once for all of it: a failed fetch isn't
  // cached, so every candidate of both scans used to run its own three tries
  // (12 s, then no better answer). And the player waits for it until `until`
  // at most. Without all the links (only a complete set is cached) any target
  // could be one click away, so it pays as the closest. It used to count as
  // far: up to 80 points for that click.
  const inTime = promise => within(promise, Math.max(0, until - Date.now()));
  let links = await inTime(getPageLinks(currentArticle, lang).catch(() => new Set()));
  const blind = links === LATE || cacheGet(linkCache, cacheKey(lang, currentArticle)) === undefined;
  if (links === LATE) links = new Set();
  const scan = async (fetches) => {
    const budget = { left: fetches, links };
    const out = [];
    for (const [key, entry] of marathon.candidates) {
      if (usedTitles.has(key)) continue;
      if (!entry.data) continue;
      if (key === currentNorm) continue;

      let hops = await computeDistance(currentArticle, entry.title, entry.data, lang, budget);
      if (blind) hops = Math.min(hops, 2);
      if (hops < 2) continue; // 1-hop filtered per design: forces strategy

      out.push({ key, entry, hops });
      // Short-circuit on a 2-hop find — can't get any closer than the floor.
      if (hops === 2) break;
    }
    return out;
  };
  const closest = async () => {
    const out = await scan(0);
    if (!out.length || out.some(c => c.hops <= 3)) return out;
    const verified = await inTime(scan(20));
    return verified === LATE ? out : verified;
  };

  let sampled = await closest();
  if (!sampled.length) {
    // Exhaustion guard: if every WARMED candidate has already been shown to
    // this player (all consumed by prior hits/skips), recycle the used-set so
    // the round continues with repeats instead of dead-ending into a permanent
    // "warming up…" while the clock keeps running. Only when there's actually a
    // warmed pool to recycle — otherwise this is a transient "still warming"
    // null and the client should keep polling.
    const warmed = [...marathon.candidates.values()].filter(e => e.data);
    const everyWarmedUsed = warmed.length > 0 &&
      warmed.every(e => usedTitles.has(normalizeArticle(e.title)) || normalizeArticle(e.title) === currentNorm);
    // Or the unused ones are all one link away and there are no more to come.
    if (everyWarmedUsed || (marathon.dry && warmed.length > 1)) {
      usedTitles.clear();
      // Keep the target the player just skipped (or hit) out of the recycled
      // set when there is anything else to offer; with one warmed candidate a
      // skip handed back the very same target and still charged for it.
      const last = rp.marathonState?.events?.at(-1)?.title;
      if (last && warmed.length > 1) usedTitles.add(normalizeArticle(last));
      sampled = await closest();
      // The others are all one link away and no more are to come: then it is
      // that one again.
      if (!sampled.length && marathon.dry && last && usedTitles.delete(normalizeArticle(last))) sampled = await closest();
    }
  }
  if (!sampled.length) {
    // Tell supplyMarathonTargets to add more (see MARATHON_WARM_AHEAD).
    marathon.pickMisses = (marathon.pickMisses || 0) + 1;
    return null;
  }

  // Stable sort: lowest hops first, ties broken by sample order (already shuffled).
  sampled.sort((a, b) => a.hops - b.hops);
  const pick = sampled[0];
  return {
    title: pick.entry.title,
    hops: Math.min(pick.hops, 4), // scoring tier clamps at 4+
    rawHops: pick.hops,
    score: marathonBasePoints(pick.hops),
  };
}

// Is this still the round `mState` was made for, with this player in it?
function marathonLive(room, roomCode, playerId, rp, mState) {
  return room.started && rooms.get(roomCode) === room && room.players.get(playerId) === rp && rp.marathonState === mState;
}

function marathonTargetMsg(mState) {
  return {
    type: 'marathon_next_target',
    target: mState.currentTarget,
    ...(mState.currentTarget ? {} : { reason: 'warming' }), // the client asks again
    liveScore: computeMarathonScore(mState.events),
  };
}

// Pick the player's next target and tell them, and tell their peers. Without
// one (targets still in preparation) the client is told to ask again.
// One pick at a time per player: a request sent during a skip's pick (a
// reconnect, a poll) shares it. On its own it could come in after the player
// had skipped the first one's target, and hand them the same one again.
function deliverMarathonTarget(room, roomCode, playerId, rp) {
  const mState = rp.marathonState;
  mState.picking ||= pickAndDeliver(room, roomCode, playerId, rp, mState).finally(() => { mState.picking = null; });
  return mState.picking;
}
async function pickAndDeliver(room, roomCode, playerId, rp, mState) {
  const here = () => rp.path[rp.path.length - 1] || room.marathon.startArticle;
  // Player priority: they wait on this pick with the round clock running.
  // It first needs getPageLinks(currentArticle), often still in flight
  // from navigate's prefetch, which this promotes. When no hop set settles
  // a candidate, computeDistance's live verification is on the critical
  // path too; it keeps this priority within the pick's budget (see
  // pickMarathonTarget).
  const until = Date.now() + CLICK_DEADLINE_MS;
  let pick = null;
  for (let tries = 0; tries < 2 && !pick; tries++) {
    const step = rp.steps.at(-1);
    pick = await withWikiPriority(() => pickMarathonTarget(room, rp, here(), until));
    // A pick that took so long that a new round began must not touch it.
    if (!marathonLive(room, roomCode, playerId, rp, mState)) return;
    if (!pick) break;
    // The player clicked on meanwhile: the distances are from the old article.
    // Once more from the new one; if they moved again, the client asks again.
    if (rp.steps.at(-1) !== step) pick = null;
  }
  if (!pick) return sendSSE(playerId, marathonTargetMsg(mState));
  mState.currentTarget = {
    title: pick.title,
    hops: pick.hops,
    score: pick.score,
    shownAtStep: rp.path.length - 1,
  };
  mState.usedTitles.add(normalizeArticle(pick.title));
  noteMarathonShown(room.marathon, pick.title, room.lang || DEFAULT_LANG);
  // First real target delivered. If the round clock was deferred while the
  // candidate pool warmed (degraded 429 path), start it now and broadcast the
  // corrected deadline so warming didn't cost the player any round time.
  if (!room.marathon.timerStarted) startMarathonClock(room, roomCode, { reanchor: true, broadcast: true });
  sendSSE(playerId, marathonTargetMsg(mState));
  // Broadcast a player_progress so peers learn this player's new target.
  // Marathon's pill bar uses this to filter who's visible (only show
  // players with the same target as you, plus yourself).
  broadcastToRoom(roomCode, {
    type: 'player_progress',
    playerId,
    name: rp.name,
    color: rp.color,
    steps: rp.path.length,
    currentArticle: here(),
    visited: rp.visited.length,
    mode: 'marathon',
    target: pick.title,
  });
}

// Called from the navigate handler in marathon mode. Checks whether the
// navigated article matches the player's current target (with a redirect
// fallback, matching classic/tri logic). On a hit: records the
// event, clears currentTarget, pushes an SSE so the client can celebrate +
// request the next target. No return value — best-effort.
// The click doesn't wait for it, so anything can have happened by the time
// Wikipedia answers.
async function handleMarathonNavigate({ room, roomCode, playerId, rp, article, rec, goal: target }, lang) {
  const mState = rp.marathonState;
  if (!target || mState?.currentTarget !== target) return;
  const targetNorm = normalizeArticle(target.title);
  const currentNorm = normalizeArticle(article);

  let matched = currentNorm === targetNorm;
  if (!matched) {
    // Every redirect to the target came with its hop sets, so an article that
    // isn't one of them can't be the target (as classic's win check does). It
    // used to ask Wikipedia about every click.
    const aliases = room.marathon?.candidates.get(targetNorm)?.data?.aliases;
    if (aliases?.complete && !aliases.has(currentNorm)) return;
    try {
      const resolved = await resolveRedirect(article, lang);
      if (normalizeArticle(resolved) === targetNorm) matched = true;
    } catch {}
  }
  if (!matched) return;
  // Only for the round, the target and the step it was clicked in: not once
  // the player left, the clock ran out (during the legality check too), the
  // target was skipped or hit by another click, or the click was undone.
  if (!marathonLive(room, roomCode, playerId, rp, mState) || mState.currentTarget !== target) return;
  const step = rp.steps.indexOf(rec);
  if (step < 0) return;

  // Clicks used on this target = steps since the target was shown.
  const clicks = Math.max(1, step - target.shownAtStep);
  mState.events.push({
    kind: 'hit',
    title: target.title,
    hops: target.hops,
    clicks,
    score: target.score,
  });
  mState.currentTarget = null;

  const live = computeMarathonScore(mState.events);
  sendSSE(playerId, {
    type: 'marathon_target_hit',
    title: target.title,
    score: target.score,
    clicks,
    hops: target.hops,
    liveScore: live,
  });
}

async function endMarathonForRoom(room, roomCode) {
  if (!room.marathon) return;
  clearMarathonTimers(room.marathon);
  room.started = false;

  const results = [];
  for (const [id, p] of room.players) {
    const score = computeMarathonScore(p.marathonState?.events || []);
    results.push({
      id, name: p.name, color: p.color,
      ...score,
      events: p.marathonState?.events || [],
      path: p.path || [],
    });
  }
  // Rank: highest total wins; tiebreak by fewest clicks (efficiency).
  results.sort((a, b) => (b.total - a.total) || (a.clicks - b.clicks));
  // Flag the winner so the client's banner logic (You Won / You Suck)
  // can match existing classic/tri behavior without re-deriving rank.
  if (results.length) results[0].isWinner = true;

  broadcastToRoom(roomCode, {
    type: 'game_over',
    mode: 'marathon',
    results,
    durationKey: room.marathon.durationKey,
    daily: !!room.daily,
    dailyMeta: room.dailyMeta || null,
  });
  logEvent('game_over', {
    roomCode, mode: 'marathon',
    durationKey: room.marathon.durationKey,
    gaveUp: false,
    topScore: results[0]?.total || 0,
    playerCount: results.length,
  });
  recordRoomEvent(room, roomCode, 'game_over', { mirror: true, mode: 'marathon', meta: { gaveUp: false, durationKey: room.marathon.durationKey, ...gameFlags(room) } });
}

// ─── Game Logic ───
function initRoom(code, hostId, hostName, lang = DEFAULT_LANG) {
  return {
    host: hostId,
    players: new Map([[hostId, newPlayerState(hostName, 0)]]),
    mode: 'classic', // 'classic' | 'tri' | 'marathon'
    pair: null,       // classic mode
    triple: null,     // tri mode
    marathon: null,   // marathon mode: { startArticle, duration, candidates, endsAt }
    started: false,
    startTime: null,
    raceStartTime: null, // classic/tri: when game_start went out; win times count from here
    winner: null,
    destData: null, // { hop1: Set, hop2: Set, aliases: Set } for distance calc
    viewRange: null, // [minViews, maxViews] for difficulty filtering
    manualArticles: null, // { origin, destination } or { targets: [a,b,c] }
    safeMode: false, // host's classroom toggle: no adult articles (see safeModeOn)
    giveUpVotes: new Set(), // set of playerIds who voted to give up
    singlePlayer: false, // true if room is single-player only
    colorIndex: 1, // next color index (host already took 0)
    lang: normalizeLang(lang), // Wikipedia language for this room
  };
}

// Player colors — assigned in join order per room
// Muted fills that all carry white text. 16 so a full classroom room still
// gets mostly distinct colours; beyond that they repeat (names tell apart).
const PLAYER_COLORS = [
  '#7c6fad', '#5a9e8f', '#b07850', '#5a8ab5', '#a86060', '#8a6aaa', '#508f80', '#b08a55',
  '#9a6a8f', '#6a8f4f', '#b56a7a', '#4f7fa0', '#a0884a', '#7a7ab5', '#5f9aa8', '#9a7560',
];
// Room size cap. Was 8; raised so a class or a streamer's chat fits in one
// room. Every navigate costs server-side Wikipedia lookups through the shared
// WIKI_MAX_CONCURRENT queue, so raise this further only with that in mind.
const MAX_ROOM_PLAYERS = 30;

function newPlayerState(name, roomColorIndex) {
  const color = PLAYER_COLORS[(roomColorIndex || 0) % PLAYER_COLORS.length];
  return {
    name,
    color,
    path: [],
    // One record per path entry: { at (click arrival), illegal, hits (tri
    // targets reached) }. Background checks hold their record, so an undone
    // or replaced step can't be taken for the one they checked.
    steps: [],
    finished: false,
    finishTime: null,
    // Tri mode: which targets has this player visited
    visited: [],
    // distances[i] is the hop count of path[i]. Missing here, warmDestination
    // threw on p.distances[0] for a late joiner and skipped the broadcast.
    distances: [],
  };
}

async function startGameForRoom(room, roomCode) {
  room.started = true;
  room.startTime = Date.now();
  room.raceStartTime = null; // stamped as game_start goes out (classic/tri, below)
  room.winner = null;
  room.giveUpVotes.clear(); // Reset votes for new game
  // The previous round's destination data must not score this one. play_again
  // kept it, so the distance HUD/arrows pointed at the OLD destination until
  // the new cache landed (6-30s under load).
  room.destData = null;
  room.triDestData = null;
  const viewRange = room.viewRange || null;
  const lang = room.lang || DEFAULT_LANG;

  // Marathon has a fundamentally different lifecycle (timer-driven, endless
  // target stream) so it gets its own entry point. Everything downstream
  // stays branched on room.mode so classic/tri state paths don't run.
  if (room.mode === 'marathon') {
    await startMarathonForRoom(room, roomCode);
    return;
  }

  if (room.mode === 'classic') {
    // Use manual articles if set, otherwise generate random
    const ma = room.manualArticles || {};
    if (ma.origin && ma.destination) {
      room.pair = { origin: ma.origin, destination: ma.destination };
    } else if (ma.origin || ma.destination) {
      const randomPair = await getSafeRandomPair(room, viewRange, lang);
      room.pair = {
        origin: ma.origin || randomPair.origin,
        destination: ma.destination || randomPair.destination,
      };
    } else {
      room.pair = await getSafeRandomPair(room, viewRange, lang);
    }
    // Re-entrancy guard. startGameForRoom is async and fire-and-forget from its
    // callers, so a concurrent return_to_lobby / play_again / second start can null
    // or replace room.pair while we're parked on an await below. Capture the pair we
    // built; after every await we re-check identity and abort if it changed, rather
    // than dereference a stale/null room.pair (was: unhandled_rejection crash here).
    const _pair = room.pair;
    // Resolve redirects to canonical titles, keep originals for fallback matching.
    // Pool pairs are already canonical — skip the network roundtrip.
    // game_start waits on this and on the backlink guardrail below (the Start
    // button spins, with a 15s client watchdog), so both run at player
    // priority. The cacheDestination warm launched after game_start stays
    // background.
    const origDest = room.pair.destination;
    if (!room.pair.fromPool) {
      // Await into temps, then re-check identity before assigning. (A bare
      // `room.pair.x = await …` would resolve the LHS object BEFORE the await and
      // silently write to the orphaned old pair; the crash then lands on the next
      // bare room.pair read. Guarding here keeps room.pair reads/writes honest.)
      const _o = await withWikiPriority(() => resolveRedirect(room.pair.origin, lang));
      if (room.pair !== _pair) return;
      room.pair.origin = _o;
      const _d = await withWikiPriority(() => resolveRedirect(room.pair.destination, lang));
      if (room.pair !== _pair) return;
      room.pair.destination = _d;
    }
    room.pair.destinationOriginal = origDest;
    // One typed word plus a random half, or two titles that are the same page
    // under different names ("USA" / "United States"), can resolve to a pair
    // with no race in it. The client only compares the raw strings.
    if (!room.pair.fromPool && normalizeArticle(room.pair.origin) === normalizeArticle(room.pair.destination)) {
      const dest = room.pair.destination;
      room.started = false;
      room.manualArticles = null;
      room.pair = null;
      sendSSE(room.host, {
        type: 'start_rejected',
        reason: 'same_article',
        destination: dest,
        message: `"${dest.replace(/_/g, ' ')}" is both the start and the goal — pick a different goal.`,
        daily: !!room.daily,
      });
      return;
    }
    // Guardrail: reject manually-set destinations with too few backlinks.
    // Pool destinations are curated so we skip; live-generated fallbacks
    // would already be popular enough. The threshold of 15 is empirical:
    // a 7-backlink destination produced a 15-min unwinnable game, while one
    // with 1585 backlinks was fine. Below 15 the game has too few entry
    // paths for realistic play.
    const manualDest = !!(room.manualArticles && room.manualArticles.destination);
    if (manualDest) {
      const MIN_BACKLINKS = 15;
      try {
        // countBacklinks resolves redirects + returns null on fetch failure so
        // a transient 429 can't get a popular destination wrongly rejected.
        const backlinkCount = await withWikiPriority(() => countBacklinks(room.pair.destination, MIN_BACKLINKS, lang));
        if (room.pair !== _pair) return; // pair reset during the backlink await → abort
        if (backlinkCount !== null && backlinkCount < MIN_BACKLINKS) {
          const dest = room.pair.destination;
          logEvent('start_rejected_sparse', {
            roomCode, lang, destination: dest, backlinks: backlinkCount, threshold: MIN_BACKLINKS,
            daily: !!room.daily, dailyDate: room.dailyMeta?.date || null,
          });
          // Self-heal: if this was a daily room, blacklist the destination AND
          // invalidate the cached daily for the same date. The next /daily or
          // start_daily call will derive a fresh pair (next deterministic seed
          // slot), so all subsequent viewers see a different — and hopefully
          // valid — puzzle for today. One user's failure fixes the day.
          if (room.daily && room.dailyMeta?.date) {
            rejectedDailyDestinations.add(dest);
            dailyChallengeCache.delete(room.dailyMeta.date);
          }
          // Reset room so the host can try again
          room.started = false;
          room.manualArticles = null;
          room.pair = null;
          sendSSE(room.host, {
            type: 'start_rejected',
            reason: 'destination_too_isolated',
            destination: dest,
            backlinks: backlinkCount,
            // Daily-specific message: hide the curation detail, frame as
            // recoverable. The client routes daily rejections to home where
            // the now-self-healed daily can be retried.
            message: room.daily
              ? "Today's daily had a snag — we picked a new one. Try again."
              : `"${dest.replace(/_/g, ' ')}" has too few links to be a playable destination — try a more well-known article.`,
            daily: !!room.daily,
          });
          return;
        }
      } catch (e) {
        // Wikipedia API hiccup — fail open (let the game proceed) rather
        // than blocking the host on a transient network error.
        console.error('Backlink guardrail check failed, allowing game:', e.message);
      }
    }
    for (const [, p] of room.players) {
      Object.assign(p, { path: [room.pair.origin], steps: [stepRecord()], finished: false, finishTime: null, visited: [], distances: [] });
    }
    // Start the race clock as game_start goes out, not at room.startTime. The
    // player can't click before this lands, and their on-screen timer starts on
    // it (startGameUI). Between the two is our own Wikipedia-bound setup:
    // resolveRedirect for a non-pool pair, and countBacklinks for a manual
    // destination, whose title lookup is uncached, so every daily makes a live
    // request. That took 0.2-0.3s warm and 0.7-1.3s cold locally, more under 429
    // backoff, and was billed to every winner, like the validation lag that
    // handleAction's arrival stamp keeps out. (Marathon anchors endsAt after
    // its pre-warm wait the same way.) room.startTime stays the request time for
    // game_over's wall-clock durationMs. Math.max: a wall clock stepped back
    // mid-setup must not make a race time longer than one from startTime.
    room.raceStartTime = Math.max(room.startTime, Date.now());
    broadcastToRoom(roomCode, {
      type: 'game_start',
      mode: 'classic',
      origin: room.pair.origin,
      destination: room.pair.destination,
      lang,
    });
    logEvent('game_started', {
      roomCode, mode: 'classic', lang,
      singlePlayer: !!room.singlePlayer,
      playerCount: room.players.size,
      viewRange: room.viewRange,
      origin: room.pair.origin,
      destination: room.pair.destination,
      manual: !!room.manualArticles,
    });
    recordRoomEvent(room, roomCode, 'game_started', { mirror: true, lang, mode: 'classic', meta: gameFlags(room) });
    // Cache destination backlinks async (don't block game start). Catch
    // errors so a Wikipedia hiccup doesn't produce an unhandled rejection;
    // the player just plays without an initial-distance badge, which is fine.
    const warmDestination = (attempt) => cacheDestination(room.pair.destination, lang)
      .then(async destData => {
        // Same identity guard as above: a quick game and a play_again can
        // start the next round before this resolves, and this data belongs
        // to the round that launched it.
        if (room.pair !== _pair) return;
        room.destData = destData;
        const dist = await computeDistance(room.pair.origin, room.pair.destination, destData, lang);
        if (room.pair !== _pair) return;
        // Origin is path[0], so its distance belongs at index 0. Assign by
        // index, not push: this .then can resolve AFTER a fast player's first
        // navigate already wrote distances[1], and a push would then land the
        // origin distance at the wrong slot. distances[i] === hop of path[i].
        for (const [, p] of room.players) p.distances[0] = dist;
        broadcastToRoom(roomCode, { type: 'distance_update', distances: getDistanceMap(room) });
      })
      .catch(e => {
        console.error('Classic distance-cache error:', e.message);
        // cacheDestination refuses data built on a failed backlink fetch (a
        // 429 storm); one more try a little later usually lands, and the
        // badge then appears mid-game instead of never.
        if (attempt < 1 && room.pair === _pair && room.started) {
          setTimeout(() => { if (room.pair === _pair && room.started) warmDestination(attempt + 1); }, 8000);
        }
      });
    warmDestination(0);
  } else {
    // Use manual articles if set, otherwise generate random.
    // Duplicate targets would make the game unwinnable (two visited slots map
    // to the same article but we require 3 distinct entries in `visited`) —
    // reject and fall back to random.
    const manualTargets = room.manualArticles?.targets;
    const manualOk = Array.isArray(manualTargets)
      && manualTargets.length === 3
      && manualTargets.every(t => t) // set_articles keeps blank slots for the lobby preview
      && new Set(manualTargets.map(t => normalizeArticle(t))).size === 3;
    if (manualOk) {
      room.triple = { targets: manualTargets };
    } else {
      room.triple = await getSafeRandomTriple(room, viewRange, lang);
    }
    // Resolve the targets to canonical titles, as classic does for its pair:
    // a target that is a redirect title ("Rooster" → Chicken, or a pool title
    // that Wikipedia has since moved, like Scrubs_season_10) could only be hit
    // by a link spelled exactly that way, because checkWin compares titles
    // and the player lands on the canonical page. The originals stay as
    // aliases so a link to the old spelling still counts. Pool triples are
    // resolved too: the pool drifts between refreshes, and redirectCache makes
    // repeats free. Same identity guard as classic across the awaits.
    const _triple = room.triple;
    const originals = room.triple.targets.slice();
    const resolved = [];
    for (const t of originals) {
      const r = await withWikiPriority(() => resolveRedirect(t, lang));
      if (room.triple !== _triple) return;
      resolved.push(r);
    }
    if (new Set(resolved.map(normalizeArticle)).size === 3) {
      room.triple.targets = resolved;
      room.triple.aliases = originals;
    }
    const startArticle = room.triple.targets[0];
    for (const [, p] of room.players) {
      Object.assign(p, { path: [startArticle], steps: [stepRecord(null, [startArticle])], finished: false, finishTime: null, visited: [startArticle], distances: [] });
    }
    // Race clock starts as game_start goes out (see classic above): a pool miss
    // waits on live triple generation first.
    room.raceStartTime = Math.max(room.startTime, Date.now());
    broadcastToRoom(roomCode, {
      type: 'game_start',
      mode: 'tri',
      origin: startArticle,
      targets: room.triple.targets,
      lang,
    });
    logEvent('game_started', {
      roomCode, mode: 'tri', lang,
      singlePlayer: !!room.singlePlayer,
      playerCount: room.players.size,
      viewRange: room.viewRange,
      targets: room.triple.targets,
      manual: !!room.manualArticles,
    });
    recordRoomEvent(room, roomCode, 'game_started', { mirror: true, lang, mode: 'tri', meta: gameFlags(room) });
    // Cache destination data for unvisited tri targets (targets[1] and targets[2])
    room.triDestData = {};
    for (const t of room.triple.targets.slice(1)) {
      cacheDestination(t, lang).then(destData => {
        room.triDestData[t] = destData;
        // Compute initial distances for all players
        computeTriDistances(room, roomCode, startArticle);
      }).catch(e => console.error('Tri cache error:', e.message));
    }
  }
}

async function computeTriDistances(room, roomCode, article) {
  if (!room || !room.triDestData || !room.triple) return;
  const lang = room.lang || DEFAULT_LANG;
  const targets = room.triple.targets.slice(1); // the 2 destination targets
  const promises = targets.map(async t => {
    const destData = room.triDestData[t];
    if (!destData) return { target: t, distance: null };
    const d = await computeDistance(article, t, destData, lang);
    return { target: t, distance: d };
  });
  const results = await Promise.all(promises);
  const triDists = {};
  for (const r of results) triDists[r.target] = r.distance;
  // Store per-player tri distances
  for (const [pid, p] of room.players) {
    if (p.finished) continue;
    const currentArticle = p.path[p.path.length - 1];
    // Only compute for the article the player is on
    if (currentArticle === article || article === null) {
      p.triDistances = triDists;
    }
  }
  const currentRoom = rooms.get(roomCode);
  if (currentRoom && currentRoom.started) {
    broadcastToRoom(roomCode, { type: 'distance_update', distances: getDistanceMap(currentRoom) });
  }
}

function getDistanceMap(room) {
  const map = {};
  for (const [pid, p] of room.players) {
    const len = p.distances.length;
    const curr = len > 0 ? p.distances[len - 1] : null;
    const prev = len > 1 ? p.distances[len - 2] : null;
    const entry = { name: p.name, color: p.color, distance: curr, prev, steps: p.path.length - 1 };
    if (room.mode === 'tri' && p.triDistances) {
      entry.triDistances = p.triDistances;
      entry.visited = p.visited ? p.visited.length : 0;
    }
    map[pid] = entry;
  }
  return map;
}

// Enforce the core game rule server-side: a player may only move to an article
// that is actually an outgoing link of the page they're currently on. The
// navigate handler otherwise trusts only that a title is well-formed
// (isValidArticle), so a scripted client could POST {type:'navigate',
// article:<destination>} and win in a single hop — and because rp.path,
// rp.finishTime and rp.distances all derive from navigate events, the public
// Daily leaderboard would be fully forgeable.
//
// Fails OPEN on any infrastructure failure (Wikipedia fetch error, incomplete
// link pagination, unexpected throw). A real player clicking a legitimate link
// must NEVER be rejected because of a transient upstream hiccup; letting a
// cheater through on a rare error is the lesser harm than wedging a real game.
//
// Kill-switch: enforcement is ON by default but can be dropped to LOG-ONLY
// (shadow mode) at runtime by setting ENFORCE_MOVE_LEGALITY=false in the
// environment — every would-be rejection is still logged (navigate_rejected
// with enforced:false), so a false-reject on live traffic can be disabled
// instantly via a config change instead of a code rollback.
const ENFORCE_MOVE_LEGALITY = process.env.ENFORCE_MOVE_LEGALITY !== 'false';
// What a click waits on Wikipedia in all: the win check gets what the legality
// check left.
const CLICK_DEADLINE_MS = 3000;
const LATE = Symbol('late');
// The promise's value, or LATE once `ms` have passed. The promise runs on.
function within(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise(r => { timer = setTimeout(r, ms, LATE); })])
    .finally(() => clearTimeout(timer));
}
async function isLegalMove(from, target, lang = DEFAULT_LANG) {
  try {
    const targetNorm = normalizeArticle(target);
    // A self-link (page linking to itself) is a harmless no-op move — never
    // worth a false rejection.
    if (normalizeArticle(from) === targetNorm) return true;

    // CRITICAL: resolve `from` through redirects before fetching its links.
    // Wikitext links routinely point at redirect forms ([[Rooster]] →
    // Chicken), and we store the player's position as the RAW clicked title.
    // prop=links on a redirect stub returns exactly one link (its target),
    // so without this resolve every click on the rendered article gets
    // rejected — prod logs showed 2,585 false rejections in one week, with
    // players hard-stuck on positions like Rooster/Spherical/Electrical_
    // voltage. resolveRedirect is cached (redirectCache), so this adds ~0ms
    // on repeat navigations.
    const fromCanonical = await resolveRedirect(from, lang);
    // resolveRedirect returns the RAW title when its lookup failed (it only
    // caches a real answer). If `from` is a redirect title, checking the
    // stub's links would then reject every real click: the stub links only
    // its target, so outLinks has one entry and the size-0 fail-open below
    // never fires. Two days of logs had 12 of 24 rejections like that, each
    // after an 11-31s wait inside a 429 storm. No verdict without a resolve.
    if (cacheGet(redirectCache, cacheKey(lang, from)) === undefined) return true;

    // Landing page IS the target: if the player's position redirects to the
    // clicked article (they're literally reading it), allow as a no-op.
    if (normalizeArticle(fromCanonical) === targetNorm) return true;

    const outLinks = await getPageLinks(fromCanonical, lang);
    // getPageLinks only CACHES complete sets. If `from` isn't cached after the
    // call, the fetch errored mid-pagination and the returned set may be
    // missing the clicked link — fail open rather than reject a real move.
    if (cacheGet(linkCache, cacheKey(lang, fromCanonical)) === undefined) return true;
    // An empty set used to pass every move ("dead-end or empty fetch — fail
    // open"). A red link (a page that does not exist) has an empty set, so one
    // step onto a red link let a modified client jump to any article, the
    // destination included, on the daily too. A complete-but-empty set now
    // goes on to the pltitles probe below: it repairs a stale set for a real
    // page and rejects a move off a missing page.

    if (outLinks.has(targetNorm)) return true;

    // The clicked link may go through a redirect, so the raw title differs
    // from what prop=links stored. Mirror checkWin's redirect fallback before
    // rejecting.
    const resolved = normalizeArticle(await resolveRedirect(target, lang));
    if (resolved !== targetNorm && outLinks.has(resolved)) return true;

    // Last resort before rejecting: ask Wikipedia DIRECTLY whether `from`
    // links to `target`. pltitles is a single-target membership probe — one
    // cheap request, no pagination, authoritative. The cached outLinks set
    // can be silently WRONG for up to 24h: in the Jul 12–13 prod incident a
    // rate-limit storm cached truncated link sets as complete, and every
    // click from those positions was rejected until players gave up (room
    // 269BF abandoned a game mid-run over it). A cached-set miss is only a
    // hypothesis; this probe is the verdict. Load is negligible — it runs
    // only on would-be rejections (~400/day vs ~2.5k navigates), and real
    // cheat attempts pay one extra request to be confirmed.
    // redirects=1 so the probe answers for the page the player is reading
    // even if fromCanonical is still a redirect title.
    const probe = await wikiAPI({
      action: 'query',
      titles: fromCanonical.replace(/ /g, '_'),
      redirects: '1',
      prop: 'links',
      pltitles: target.replace(/ /g, '_'),
      plnamespace: '0',
    }, lang);
    const probePage = Object.values(probe.query?.pages || {})[0];
    if (probePage?.links?.length > 0) {
      // Cached set was stale/poisoned — repair it in place (cacheGet hands
      // out the live Set reference) so later clicks skip the probe. With its
      // real spelling, so a later fetch of this member asks for the right page.
      rememberWikiTitle(outLinks, target);
      logEvent('legal_move_cache_repair', { from: fromCanonical, target, lang });
      return true;
    }
    return false;
  } catch (e) {
    return true; // never block a move on an unexpected error
  }
}

function stepRecord(at = null, hits = []) {
  return { at, illegal: null, hits };
}
// Tri targets in the order the path reached them.
function visitedFrom(steps) {
  return [...new Set(steps.flatMap(r => r.hits))];
}
// `rec` is the step that `article` (or the page it redirects to) belongs to.
function checkWin(room, rp, article, rec) {
  if (room.mode === 'classic') {
    const current = normalizeArticle(article);
    // Check against both resolved and original destination
    const aliases = [room.pair.destination, room.pair.destinationOriginal].filter(Boolean);
    if (aliases.some(a => normalizeArticle(a) === current)) return true;
    // Also check if the navigated article redirects to the destination
    // (async check stored for next comparison)
    return false;
  } else {
    // Tri mode: check if this article matches any unvisited target
    const current = normalizeArticle(article);
    const aliases = room.triple.aliases || [];
    room.triple.targets.forEach((t, i) => {
      const names = [t, aliases[i]].filter(Boolean).map(normalizeArticle);
      if (names.includes(current) && !rec.hits.includes(t)) rec.hits.push(t);
    });
    // A late answer can add an earlier step's target, so rebuild in step order.
    rp.visited = visitedFrom(rp.steps);
    // Win if all 3 targets visited
    return rp.visited.length >= room.triple.targets.length;
  }
}

// `rp` has just reached the goal with a click that arrived at `arrivedAt`.
function finishRace(room, roomCode, playerId, rp, arrivedAt) {
  rp.finished = true;
  // Timed from game_start going out (room.raceStartTime) to the click's
  // arrival (see handleAction), so neither our start-up setup nor our
  // validation lag reaches the results screen or the daily leaderboard.
  rp.finishTime = winTimeMs(room, arrivedAt);
  // Known, accepted limitation: the winner is still whoever's validation
  // FINISHES first. In a multiplayer photo finish, a click that arrived
  // earlier but is stuck on slower Wikipedia lookups can record the lower
  // time yet lose room.winner to a later click that validated faster.
  if (!room.winner) {
    room.winner = playerId;
    const results = [...room.players.entries()].map(([id, p]) => ({
      id, name: p.name, path: p.path,
      finished: p.finished, time: p.finishTime,
      isWinner: id === room.winner,
      visited: p.visited,
      distances: p.distances || [],
    }));
    if (room.daily) submitDailyToLeaderboard(room, false);
    broadcastToRoom(roomCode, {
      type: 'game_over',
      winner: rp.name,
      results,
      mode: room.mode,
      targets: room.mode === 'tri' ? (room.triple?.targets || null) : null,
      daily: !!room.daily,
      dailyMeta: room.dailyMeta || null,
    });
    recordRoomEvent(room, roomCode, 'game_over', { mirror: true, mode: room.mode, lang: room.lang || DEFAULT_LANG, winnerId: room.winner, meta: { gaveUp: false, winnerId: room.winner, ...gameFlags(room) } });
    logEvent('game_over', {
      roomCode,
      mode: room.mode,
      lang: room.lang || DEFAULT_LANG,
      gaveUp: false,
      winnerId: room.winner,
      winnerName: rp.name,
      durationMs: Date.now() - room.startTime,
      results: results.map(r => ({
        playerId: r.id, name: r.name,
        finished: r.finished, timeMs: r.time,
        steps: r.path.length - 1, isWinner: r.isWinner,
      })),
    });
    room.started = false;
  }
}

function broadcastCheckpoint(room, roomCode, playerId, rp, article) {
  broadcastToRoom(roomCode, {
    type: 'checkpoint_reached',
    playerId,
    name: rp.name,
    article,
    visited: [...rp.visited],
    remaining: room.triple.targets.length - rp.visited.length,
  });
}

// End the race at the step that completed it: the click on `rec` in classic;
// in tri the last step that reached a target not reached before. Timed at that
// click; clicks after it are dropped.
function finishAtStep(room, roomCode, playerId, rp, rec) {
  let last = rp.steps.indexOf(rec);
  if (room.mode === 'tri') {
    const seen = new Set();
    rp.steps.forEach((r, i) => {
      for (const t of r.hits) if (!seen.has(t)) { seen.add(t); last = i; }
    });
  }
  rp.path.length = rp.steps.length = last + 1;
  if (rp.distances.length > rp.path.length) rp.distances.length = rp.path.length;
  finishRace(room, roomCode, playerId, rp, rp.steps[last].at);
}

// The redirect lookup for a click has answered, in time or after the reply.
// Returns true if it finished the race.
function applyWinAnswer(click, resolved) {
  const { room, roomCode, playerId, rp, article, rec, round, steps } = click;
  // Undone (or cut off by an earlier finish): this answer is for nothing.
  if (!steps.includes(rec)) return false;
  if (normalizeArticle(resolved) === normalizeArticle(article)) return false;
  const live = rooms.get(roomCode) === room && room.players.get(playerId) === rp && rp.path === round && room.started;
  if (!live) {
    if (click.run) applyEndedDailyWin(click, resolved);
    return false;
  }
  if (rp.finished) return false;
  const before = rp.visited;
  if (checkWin(room, rp, resolved, rec)) {
    finishAtStep(room, roomCode, playerId, rp, rec);
    return true;
  }
  if (room.mode === 'tri') {
    for (const t of rp.visited) if (!before.includes(t)) broadcastCheckpoint(room, roomCode, playerId, rp, t);
  }
  return false;
}

// A winning click of a daily was still being checked when the round ended: the
// lookup answered late and they gave up, or they left. The click came first,
// so the row is a win either way.
// Works from what the click captured; the room and player may be gone.
function applyEndedDailyWin(click, resolved) {
  const { room, roomCode, playerId, rp, rec, run, goals, round, path, steps, distances } = click;
  if (!goals.includes(normalizeArticle(resolved))) return;
  if (run.row?.committed) return; // no longer waiting (cap or shutdown)
  const end = steps.indexOf(rec) + 1;
  // Lookups can answer in any order: the earliest winning step stands.
  if (run.row?.entry.won && run.row.entry.steps <= end - 1) return;
  const finished = path.slice(0, end);
  const timeMs = Math.max(0, rec.at - click.raceStart);
  const fields = {
    entry: dailyEntry(room, finished, distances.slice(0, end), true, timeMs),
    records: steps.slice(0, end),
    endedAt: rec.at,
  };
  const ended = !!run.row; // they have a result screen (a loss, or a later win)
  logEvent('late_daily_win', { roomCode, playerId, article: click.article, ended });
  if (ended) Object.assign(run.row, fields);
  else {
    room.dailySubmitted = true;
    addDailyRow(run, { date: room.dailyMeta.date, room, ...fields });
  }
  // Still here, on that result screen: correct it.
  if (ended && rooms.get(roomCode) === room && room.players.get(playerId) === rp && rp.path === round) {
    rp.finished = true;
    rp.finishTime = timeMs;
    room.winner = playerId;
    broadcastToRoom(roomCode, {
      type: 'game_over',
      corrected: true,
      winner: rp.name,
      results: [{ id: playerId, name: rp.name, path: finished, finished: true, time: timeMs, isWinner: true, visited: rp.visited, distances: distances.slice(0, end) }],
      mode: room.mode,
      targets: null,
      daily: true,
      dailyMeta: room.dailyMeta,
    });
  }
}

// ─── Per-player action serialization ───
// `navigate` is not atomic: isLegalMove awaits Wikipedia (can take 1-2s on a
// cold link cache), and only AFTER that does it commit the new position to
// rp.path. A player who clicks again inside that window had their second
// request validated against the PRE-commit position, so a perfectly legal
// link got rejected. Worse, the client's rollback then failed (see the
// move_rejected handler in index.html) and client/server positions diverged
// permanently — every later click was checked against a stale `from` and
// rejected too. Prod evidence: one player logged 97 rejections in 6 minutes,
// all from a position they had already navigated away from.
//
// Chaining each player's actions onto a per-player promise makes the
// read-validate-commit sequence atomic with respect to that player. Different
// players still run fully in parallel — the chain is keyed by playerId.
const playerActionQueue = new Map(); // playerId -> Promise (tail of the chain)

function serializePerPlayer(playerId, fn) {
  const prev = playerActionQueue.get(playerId) || Promise.resolve();
  // Swallow the predecessor's rejection so one failed action can't poison
  // every subsequent action for that player.
  const next = prev.catch(() => {}).then(fn);
  playerActionQueue.set(playerId, next);
  // Drop the entry once this is the last link in the chain, so the Map does
  // not grow unbounded across the lifetime of the process.
  next.catch(() => {}).finally(() => {
    if (playerActionQueue.get(playerId) === next) playerActionQueue.delete(playerId);
  });
  return next;
}

async function handleAction(playerId, msg, req = null) {
  // Stamp arrival HERE, before the per-player queue, so a winning click is
  // timed from when it reached us. Validation after this point is our own
  // Wikipedia-bound work (shared WIKI_MAX_CONCURRENT queue + 429 backoff; Oct 18
  // prod: 1.45% of /action took >3s, p99 10s, max 33s), and a click queued
  // behind the same player's previous slow click waits on top of that. Stamping
  // inside handleActionInner would bill the player for all of it.
  const arrivedAt = Date.now();
  // Navigate and its undo need ordering (they read-modify-write rp.path), and
  // so does surrendering a daily: clicks that arrived first are decided first,
  // so a winning one still wins. Everything else stays unserialized so a slow
  // action can't head-of-line block unrelated ones.
  const room = rooms.get(players.get(playerId)?.roomCode);
  const daily = !!room?.daily;
  // Marathon: a click can only hit the target the player had when it arrived.
  const goal = room?.players.get(playerId)?.marathonState?.currentTarget || null;
  if (msg.type === 'navigate' || msg.type === 'navigate_undo' || (daily && (msg.type === 'give_up_vote' || msg.type === 'end_round'))) {
    const round = roundOf(playerId);
    // A daily click counts from arrival: a loss saved meanwhile (a second tab)
    // waits for it, and so does shutdown.
    let done;
    if (room?.dailyRun && msg.type === 'navigate') trackDailyCheck(room.dailyRun, new Promise(r => { done = r; }));
    return serializePerPlayer(playerId, () => {
      // Queued across a restart: it was aimed at the round before.
      const now = roundOf(playerId);
      if (now && now !== round) return { ok: false, error: 'not_started' };
      return handleActionInner(playerId, msg, req, arrivedAt, goal);
    }).finally(() => done?.());
  }
  return handleActionInner(playerId, msg, req, arrivedAt);
}

// What tells one round from the next: each gives a player a new path array.
function roundOf(playerId) {
  return rooms.get(players.get(playerId)?.roomCode)?.players.get(playerId)?.path;
}

// Race time (ms since room.raceStartTime, i.e. since game_start went out) for a
// win whose click arrived at `arrivedAt`. Falls back to the processing-time
// stamp (now - raceStartTime) when the arrival isn't inside this round: before
// the race started (a click queued across a play_again restart) or after now
// (wall clock stepped back). raceStartTime is never before room.startTime, so
// the result is never negative, never NaN, and never greater than the old
// `Date.now() - room.startTime`. Server clocks only — a client-sent time is
// never trusted. null if this round's race clock hasn't started.
function winTimeMs(room, arrivedAt) {
  if (!Number.isFinite(room.raceStartTime)) return null;
  const processingMs = Math.max(0, Date.now() - room.raceStartTime);
  const arrivalMs = arrivedAt - room.raceStartTime;
  return (arrivalMs >= 0 && arrivalMs <= processingMs) ? arrivalMs : processingMs;
}

async function handleActionInner(playerId, msg, req = null, arrivedAt = Date.now(), goal = null) {
  console.log(`[${playerId.slice(0,8)}] ${msg.type}`, msg.type === 'navigate' ? msg.article : '');

  switch (msg.type) {

    case 'create_room': {
      const code = generateRoomCode();
      const name = cleanPlayerName(msg.name, 'Player', MAX_NAME_LEN);
      const lang = normalizeLang(msg.lang);
      const player = players.get(playerId);
      if (player) {
        if (player.roomCode) removeFromRoom(playerId, player.roomCode);
        player.name = name;
        player.roomCode = code;
      }
      rooms.set(code, initRoom(code, playerId, name, lang));
      sendSSE(playerId, { type: 'room_created', code, playerId, lang });
      broadcastToRoom(code, {
        type: 'player_list',
        players: [...rooms.get(code).players.entries()].map(([id, p]) => ({ id, name: p.name, color: p.color })),
        host: playerId,
      });
      return { ok: true, code };
    }

    case 'join_room': {
      const code = (msg.code || '').toUpperCase().trim();
      const room = rooms.get(code);
      if (!room) return { ok: false, error: 'Room not found' };
      // Solo and daily rooms have no invite. After game_over they have
      // started=false, so a guessed code let a stranger join a finished daily
      // room and rename its leaderboard entry. Same reply as a missing room.
      if (room.singlePlayer || room.daily) return { ok: false, error: 'Room not found' };
      if (room.started) return { ok: false, error: 'Game already in progress' };
      if (room.players.size >= MAX_ROOM_PLAYERS) return { ok: false, error: `Room is full (max ${MAX_ROOM_PLAYERS})` };

      const name = cleanPlayerName(msg.name, 'Player', MAX_NAME_LEN);
      const player = players.get(playerId);

      // Leave prior room first — otherwise the player has stale state in both
      // rooms, the old host pointer dangles, and player_list broadcasts keep
      // firing for a ghost member.
      if (player && player.roomCode && player.roomCode !== code) removeFromRoom(playerId, player.roomCode);

      if (player) {
        player.name = name;
        player.roomCode = code;
      }
      // Find the lowest-index color not currently in use by any active player.
      // Previously this was a monotonic counter, which after 8 join+leave
      // cycles wrapped back to 0 and collided with the host's color.
      const usedColors = new Set();
      for (const [, p] of room.players) usedColors.add(p.color);
      // Every colour taken: spread the repeats instead of all reusing #0.
      let pickedColorIdx = room.players.size % PLAYER_COLORS.length;
      for (let i = 0; i < PLAYER_COLORS.length; i++) {
        if (!usedColors.has(PLAYER_COLORS[i])) { pickedColorIdx = i; break; }
      }
      room.players.set(playerId, newPlayerState(name, pickedColorIdx));
      // Keep colorIndex incrementing for any legacy callers, but the actual
      // assignment now uses the lowest-unused slot above.
      room.colorIndex++;
      sendSSE(playerId, { type: 'room_joined', code, playerId, lang: room.lang || DEFAULT_LANG });
      sendSSE(playerId, { type: 'mode_changed', mode: room.mode });
      sendSSE(playerId, safeModeMessage(room));
      broadcastToRoom(code, {
        type: 'player_list',
        players: [...room.players.entries()].map(([id, p]) => ({ id, name: p.name, color: p.color })),
        host: room.host,
      });
      return { ok: true };
    }

    case 'set_safe_mode': {
      const player = players.get(playerId);
      if (!player) return { ok: false };
      const room = rooms.get(player.roomCode);
      if (!room || room.host !== playerId) return { ok: false, error: 'Only host can change Safe mode' };
      if (room.started) return { ok: false, error: 'Cannot change Safe mode during a game' };
      room.safeMode = !!msg.on;
      if (room.safeMode) {
        // Articles the host already typed may now be off limits.
        const m = room.manualArticles;
        const bad = m && firstExplicitTitle([m.origin, m.destination, ...(m.targets || [])]);
        if (bad) room.manualArticles = null;
        if (bad) broadcastToRoom(player.roomCode, { type: 'articles_updated', manualArticles: null });
      }
      broadcastToRoom(player.roomCode, safeModeMessage(room));
      return { ok: true };
    }

    case 'set_mode': {
      const player = players.get(playerId);
      if (!player) return { ok: false };
      const room = rooms.get(player.roomCode);
      if (!room || room.host !== playerId) return { ok: false, error: 'Only host can change mode' };
      if (room.started) return { ok: false };
      const mode = msg.mode === 'tri' ? 'tri' : msg.mode === 'marathon' ? 'marathon' : 'classic';
      room.mode = mode;
      // Marathon carries an extra `duration` option from the client.
      if (mode === 'marathon' && MARATHON_DURATIONS_MS[msg.duration]) {
        room.marathonDurationKey = msg.duration;
      }
      broadcastToRoom(player.roomCode, { type: 'mode_changed', mode, duration: room.marathonDurationKey });
      return { ok: true };
    }

    case 'set_difficulty': {
      const player = players.get(playerId);
      if (!player) return { ok: false };
      const room = rooms.get(player.roomCode);
      if (!room || room.host !== playerId) return { ok: false, error: 'Only host can change difficulty' };
      if (room.started) return { ok: false };
      // msg.viewRange = [minViews, maxViews] (monthly, last 30 days)
      room.viewRange = parseViewRange(msg.viewRange);
      broadcastToRoom(player.roomCode, { type: 'difficulty_changed', viewRange: room.viewRange });
      return { ok: true };
    }

    case 'start_game': {
      const player = players.get(playerId);
      if (!player) return { ok: false };
      const room = rooms.get(player.roomCode);
      if (!room || room.host !== playerId) return { ok: false, error: 'Only host can start' };
      // A second start while a round is running (or still starting: the
      // client's 15s watchdog re-enables the button during a slow
      // countBacklinks) restarted the game under everyone: new pair, every
      // path reset, a second game_start.
      if (room.started) return { ok: false, error: 'Game already started' };
      // Single player or multiplayer (2+)
      if (room.singlePlayer) {
        if (room.players.size < 1) return { ok: false, error: 'Need at least 1 player' };
      } else {
        if (room.players.size < 2) return { ok: false, error: 'Need at least 2 players' };
      }
      // Accept words from the client if provided (validated). Words the host
      // typed but that fail validation are an error, not a silent fallback to
      // whatever set_articles stored earlier (possibly with blank slots).
      if (msg.origin && msg.destination) {
        if (!isValidArticle(msg.origin) || !isValidArticle(msg.destination)) return { ok: false, error: 'Invalid article title' };
        room.manualArticles = { origin: msg.origin, destination: msg.destination };
      } else if (Array.isArray(msg.targets)) {
        if (msg.targets.length !== 3 || !msg.targets.every(t => isValidArticle(t))) return { ok: false, error: 'Invalid article title' };
        room.manualArticles = { targets: msg.targets };
      }
      if (safeModeOn(room) && room.manualArticles) {
        const m = room.manualArticles;
        const bad = firstExplicitTitle([m.origin, m.destination, ...(m.targets || [])]);
        if (bad) { room.manualArticles = null; return { ok: false, error: SAFE_MODE_ARTICLE_ERROR(bad) }; }
      }
      startGameForRoom(room, player.roomCode);
      return { ok: true };
    }


    case 'navigate': {
      const clickStart = Date.now();
      const player = players.get(playerId);
      if (!player) return { ok: false, error: 'session_lost' };
      const room = rooms.get(player.roomCode);
      if (!room || !room.started) {
        // Log rejection so we can measure how often the UI thinks a nav
        // worked but the server discarded it (reconnect ghosts, late joiners).
        const reason = !room ? 'no_room' : 'not_started';
        logEvent('navigate_rejected', {
          playerId,
          roomCode: player.roomCode,
          article: msg.article,
          reason,
        });
        recordEvent('navigate_rejected', { playerId, roomCode: player.roomCode, meta: { article: msg.article, reason } });
        if (!room) {
          // Tell the client its game state is stale so it can show a message
          // and reset back to home — otherwise the user keeps clicking links
          // that are silently dropped (the bug we saw in prod logs).
          sendSSE(playerId, { type: 'session_lost', reason });
          return { ok: false, error: 'session_lost' };
        }
        // The room is alive, the round just ended: a click that was in flight
        // (or queued behind a slow check) when someone won, or when the
        // marathon clock ran out. That player is on the results screen, or is
        // about to be; session_lost here threw them to home with "Your game
        // session expired" (13 cases in two days of logs). A plain refusal
        // lets the client undo the optimistic move and stay where it is.
        return { ok: false, error: 'not_started' };
      }
      const rp = room.players.get(playerId);
      if (!rp || rp.finished) {
        const reason = !rp ? 'not_participant' : 'finished';
        logEvent('navigate_rejected', {
          playerId,
          roomCode: player.roomCode,
          article: msg.article,
          reason,
        });
        recordEvent('navigate_rejected', { playerId, roomCode: player.roomCode, meta: { article: msg.article, reason } });
        if (!rp) sendSSE(playerId, { type: 'session_lost', reason });
        return { ok: false, error: reason };
      }
      // Classic/tri: no move counts until game_start goes out (raceStartTime).
      // Before that the round's starting positions aren't assigned (in a new
      // room rp.path is still [], so the legality check below has no "from" and
      // is skipped), and a real client can't click: links only appear once
      // game_start lands. A scripted client could otherwise post the
      // destination straight after start_daily's reply and take a 0-step, ~1ms
      // win at the top of the daily leaderboard. Marathon runs its own clock
      // and never sets raceStartTime.
      if (room.mode !== 'marathon' && !Number.isFinite(room.raceStartTime)) {
        logEvent('navigate_rejected', {
          playerId, roomCode: player.roomCode, article: msg.article, reason: 'before_start',
        });
        recordEvent('navigate_rejected', { playerId, roomCode: player.roomCode, mode: room.mode, meta: { article: msg.article, reason: 'before_start' } });
        return { ok: false, error: 'not_started' };
      }

      const article = msg.article;
      if (!isValidArticle(article)) return { ok: false, error: 'Invalid article' };
      // Safe mode: the client already refuses these links; this stops a
      // modified client. `from` snaps the caller back to where the server has them.
      if (safeModeOn(room) && isExplicitTitle(article)) {
        logEvent('navigate_rejected', { playerId, roomCode: player.roomCode, article, reason: 'safe_mode' });
        return { ok: false, error: 'safe_mode', from: rp.path[rp.path.length - 1] };
      }

      // Core anti-cheat: the move is only legal if `article` is actually linked
      // from the page the player is on. Without this the path (and the Daily
      // leaderboard built from it) is forgeable via direct navigate POSTs.
      // The reply waits on this check, so it runs at player priority, like the
      // marathon-hit and win-check lookups below. Wikipedia work this handler
      // launches without awaiting (distance, prefetch) starts outside those
      // spans and stays background.
      const fromArticle = rp.path[rp.path.length - 1];
      const roomCode = player.roomCode;
      const roomLang = room.lang || DEFAULT_LANG;
      // What this click belongs to. A new round replaces the arrays, and the
      // round or the whole room can go while we wait on Wikipedia.
      const click = {
        room, roomCode, playerId, rp, article, arrivedAt, goal,
        rec: stepRecord(arrivedAt),
        round: rp.path, path: rp.path, steps: rp.steps, distances: rp.distances,
        raceStart: room.raceStartTime,
        goals: [room.pair?.destination, room.pair?.destinationOriginal].filter(Boolean).map(normalizeArticle),
        run: room.daily ? room.dailyRun : null,
      };
      // The player waits on this check, and under Wikipedia rate limiting it
      // used to take 10-30s. Past the deadline (one for the whole click) the
      // move is let through (the check already fails open on errors); the
      // check still finishes in the background.
      let legal = true;
      // Solo free play has no leaderboard and nobody to cheat against, so the
      // check only costs the player wait and Wikipedia requests: skip it. Daily
      // and multiplayer rooms still verify every move.
      const needsMoveCheck = !(room.singlePlayer && !room.daily);
      if (fromArticle && needsMoveCheck) {
        const check = withWikiPriority(() => isLegalMove(fromArticle, article, roomLang));
        const judged = check.then((ok) => {
          if (!ok && ENFORCE_MOVE_LEGALITY) click.rec.illegal = { roomCode, article, from: fromArticle };
          return ok;
        });
        const verdict = await within(judged, Math.max(0, clickStart + CLICK_DEADLINE_MS - Date.now()));
        if (verdict === LATE) {
          perfCount('legalCheckLate');
          // The move stands in the game, but a daily row with it in its path
          // is left off the public board (see commitDailyRows).
          const logged = judged.then((ok) => {
            if (!ok) logEvent('navigate_rejected', { playerId, roomCode, article, from: fromArticle, reason: 'illegal_move', enforced: false, late: true });
          });
          if (click.run) trackDailyCheck(click.run, logged);
          else logged.catch(() => {});
        } else {
          legal = verdict;
        }
      }
      // The round or the whole room can have gone while we checked.
      const over = rp.path !== click.round
        || !room.started || rooms.get(roomCode) !== room || room.players.get(playerId) !== rp;
      // Marathon: nothing to record, and nothing to undo. The client may be in
      // another game by now, and a refusal would take back a move there.
      if (over && room.mode === 'marathon') return { ok: true };
      if (!legal) {
        // Log every would-be rejection (so enforcement can be monitored, and
        // shadow mode observed) — but only actually block when enforcement is on.
        logEvent('navigate_rejected', {
          playerId, roomCode: player.roomCode, article,
          from: fromArticle, reason: 'illegal_move', enforced: ENFORCE_MOVE_LEGALITY,
        });
        recordEvent('navigate_rejected', { playerId, roomCode: player.roomCode, mode: room.mode, meta: { article, from: fromArticle, reason: 'illegal_move', enforced: ENFORCE_MOVE_LEGALITY } });
        if (ENFORCE_MOVE_LEGALITY) {
          sendSSE(playerId, { type: 'move_rejected', article, from: fromArticle });
          // Echo the authoritative position on the HTTP reply too. The SSE
          // message can be delayed or dropped (reconnect window), and the
          // POST response is the one path guaranteed to reach the caller —
          // navigateTo() uses it to snap the client back into sync.
          return { ok: false, error: 'illegal_move', from: fromArticle };
        }
      }

      // The round can have moved on while we checked. Finished: an earlier
      // click turned out to be the winning one.
      if (room.mode !== 'marathon' && rp.finished) return { ok: false, error: 'finished' };
      if (over) {
        // It still arrived before the end, which matters for the daily board.
        if (click.run) {
          const ended = { ...click, path: [...click.path, article], steps: [...click.steps, click.rec] };
          if (ended.goals.includes(normalizeArticle(article))) applyEndedDailyWin(ended, article);
          else {
            const resolving = withWikiPriority(() => resolveRedirect(article, roomLang));
            const late = resolving.then(r => applyWinAnswer(ended, r));
            trackDailyCheck(click.run, late);
          }
        }
        return { ok: false, error: 'not_started' };
      }

      rp.path.push(article);
      rp.steps.push(click.rec);
      // Bind this navigation's distance slot NOW, synchronously, before any
      // await. Capturing rp.path.length-1 later (inside the async distance
      // .then, which runs after the win-check awaits) would race a concurrent
      // same-player navigate that grew rp.path in the meantime, writing this
      // article's distance into the wrong slot. distances[i] === hop of path[i].
      const navStepIndex = rp.path.length - 1;
      logEvent('navigate', {
        roomCode: player.roomCode, playerId, name: rp.name,
        article, step: rp.path.length - 1, mode: room.mode,
      });
      recordEvent('navigate', {
        playerId, roomCode: player.roomCode, mode: room.mode, lang: room.lang || DEFAULT_LANG,
        meta: { article, step: rp.path.length - 1 },
      });

      // For tri mode, include visited count in progress. For marathon, also
      // include the current target so peers can decide whether to render this
      // player's pill (only shown when their target matches yours).
      const progressMsg = {
        type: 'player_progress',
        playerId,
        name: rp.name,
        color: rp.color,
        steps: rp.path.length,
        currentArticle: article,
        visited: rp.visited.length,
        mode: room.mode,
      };
      if (room.mode === 'marathon') {
        progressMsg.target = rp.marathonState?.currentTarget?.title || null;
      }
      broadcastToRoom(player.roomCode, progressMsg);

      // Marathon has its own completion flow (record hit, clear target,
      // client requests next). Classic/tri win logic doesn't apply.
      if (room.mode === 'marathon') {
        const mLang = room.lang || DEFAULT_LANG;
        // Warm the new article's outgoing links in the background. After a
        // hit, pickMarathonTarget needs them to compute distance — without
        // this prefetch the player waits on a Wikipedia roundtrip BETWEEN
        // every target reveal, which is the biggest source of marathon lag.
        // (Background priority: if the pick or the next click check needs the
        // set while this is still queued, joining it promotes it.)
        getPageLinks(article, mLang).catch(() => {});
        // The click doesn't wait for the answer: the client learns of a hit
        // from the event. It used to, without a limit (up to 13 s in prod).
        withWikiPriority(() => handleMarathonNavigate(click, mLang))
          .catch(e => console.error('Marathon hit check error:', e.message));
        return { ok: true };
      }

      // Snapshot visited count BEFORE checkWin — checkWin mutates rp.visited
      // as a side effect. We use the delta to distinguish a newly reached
      // checkpoint from a re-visit (avoids spurious checkpoint_reached events).
      const visitedBefore = rp.visited.length;

      // Check win — first quick check, then resolve redirect if needed
      let won = checkWin(room, rp, article, click.rec);
      // Detect whether the quick check already registered a checkpoint (tri
      // mode); if nothing happened, fall through to the redirect fallback.
      const reached = won || rp.visited.length > visitedBefore;
      if (won) finishAtStep(room, roomCode, playerId, rp, click.rec);
      else if (reached && room.mode === 'tri') broadcastCheckpoint(room, roomCode, playerId, rp, rp.visited.at(-1));
      // Classic: the destination's redirect aliases are fetched at game start
      // (room.destData.aliases), so an article outside them can't be a
      // redirect to the destination and the lookup can be skipped.
      const aliasesKnown = room.mode === 'classic' && room.destData?.aliases?.complete === true;
      if (!reached && !(aliasesKnown && !room.destData.aliases.has(normalizeArticle(article)))) {
        // Try resolving the article in case it's a redirect to the destination.
        // It gets what the legality check left of the deadline; an answer that
        // is already cached still arrives before a 0 ms timer.
        const resolving = withWikiPriority(() => resolveRedirect(article, roomLang));
        const resolved = await within(resolving, Math.max(0, clickStart + CLICK_DEADLINE_MS - Date.now()));
        if (resolved === LATE) {
          // Don't hold the click: finish the check when Wikipedia answers.
          perfCount('winCheckLate');
          const late = resolving.then(r => applyWinAnswer(click, r));
          if (click.run) trackDailyCheck(click.run, late);
          else late.catch(e => logEvent('late_win_check_error', { message: e && e.message }));
        } else {
          won = applyWinAnswer(click, resolved);
        }
      }

      // Compute tri distances async
      if (room.mode === 'tri' && !won && room.triDestData) {
        const rc = player.roomCode;
        const targets = room.triple.targets.slice(1);
        const unvisited = targets.filter(t => !rp.visited.includes(t));
        if (unvisited.length > 0) {
          Promise.all(unvisited.map(async t => {
            const destData = room.triDestData[t];
            if (!destData) return;
            const d = await computeDistance(article, t, destData, roomLang);
            return { target: t, distance: d };
          })).then(results => {
            if (!rp.triDistances) rp.triDistances = {};
            for (const r of results) {
              if (r) rp.triDistances[r.target] = r.distance;
            }
            const currentRoom = rooms.get(rc);
            // Player may have left the room or joined a different one while
            // we were awaiting Wikipedia — skip broadcast in that case.
            if (currentRoom && currentRoom.started && currentRoom.players.has(playerId)) {
              broadcastToRoom(rc, { type: 'distance_update', distances: getDistanceMap(currentRoom) });
            }
          }).catch(e => console.error('Tri distance error:', e.message));
        }
      }

      // Compute distance async (classic mode only, don't block response).
      // Write the result at the step's OWN index rather than push()ing: two
      // rapid navigates resolve out of order otherwise, so distances[k] could
      // hold path[k+1]'s hop count — corrupting the closer/further arrows and
      // the results-screen replay. distances[i] === hop count of path[i].
      if (room.mode === 'classic' && !won && room.destData) {
        const rc = player.roomCode;
        computeDistance(article, room.pair.destination, room.destData, roomLang).then(dist => {
          // Only write if this step is STILL the live article at navStepIndex.
          // A navigate_undo can pop the step, or a play_again can reset the path,
          // while this multi-second Wikipedia round-trip is in flight — writing
          // unconditionally would re-grow rp.distances past path length (stale
          // trailing value → wrong live HUD distance) or pollute the next round.
          if (!rp.steps.includes(click.rec)) return; // steps only leave from the end
          rp.distances[navStepIndex] = dist;
          const currentRoom = rooms.get(rc);
          if (currentRoom && currentRoom.started && currentRoom.players.has(playerId)) {
            broadcastToRoom(rc, { type: 'distance_update', distances: getDistanceMap(currentRoom) });
          }
        }).catch(e => console.error('Distance calc error:', e.message));
      }

      return { ok: true };
    }

    case 'navigate_undo': {
      // The client optimistically navigated to an article that then failed to
      // LOAD on their end (transient fetch error / sanitizer unavailable). The
      // server may have already accepted that move, so undo it here to keep
      // rp.path aligned with what the player actually sees — otherwise the next
      // move is validated against an article they never reached.
      const player = players.get(playerId);
      if (!player) return { ok: false, error: 'session_lost' };
      const room = rooms.get(player.roomCode);
      if (!room || !room.started) return { ok: false, error: 'no_room' };
      const rp = room.players.get(playerId);
      if (!rp || rp.finished) return { ok: false, error: 'not_participant' };
      const article = msg.article;
      // No-op unless the tail still matches — if the move was already rejected
      // (illegal) or superseded, there's nothing of this article's to remove.
      if (rp.path.length > 1 && normalizeArticle(rp.path[rp.path.length - 1]) === normalizeArticle(article)) {
        rp.path.pop();
        rp.steps.pop();
        // Keep distances index-aligned with the (now shorter) path.
        if (rp.distances.length > rp.path.length) rp.distances.length = rp.path.length;
        // Tri: a target reached on an earlier step stays visited.
        if (room.mode === 'tri') rp.visited = visitedFrom(rp.steps);
        broadcastToRoom(player.roomCode, {
          type: 'player_progress',
          playerId, name: rp.name, color: rp.color,
          steps: rp.path.length, currentArticle: rp.path[rp.path.length - 1],
          visited: rp.visited.length, mode: room.mode,
        });
      }
      return { ok: true };
    }

    case 'mk_request_next': {
      // Client asks for a target. Sent once right after game_start (for the
      // first target) and after every hit or skip. Server either delivers a
      // target or tells the client to retry (candidate caches still warming).
      const player = players.get(playerId);
      if (!player) return { ok: false };
      const room = rooms.get(player.roomCode);
      if (!room || !room.started || room.mode !== 'marathon') return { ok: false };
      const rp = room.players.get(playerId);
      if (!rp || !rp.marathonState) return { ok: false };
      if (rp.marathonState.currentTarget) {
        // Already have one — idempotent: re-send so a reconnecting client
        // catches up without a spurious new target.
        sendSSE(playerId, marathonTargetMsg(rp.marathonState));
        return { ok: true };
      }
      await deliverMarathonTarget(room, player.roomCode, playerId, rp);
      return { ok: true };
    }

    case 'mk_skip': {
      // Player chose to skip the current target. Records a skip event and
      // pushes a new target via the same pick pipeline.
      const player = players.get(playerId);
      if (!player) return { ok: false };
      const room = rooms.get(player.roomCode);
      if (!room || !room.started || room.mode !== 'marathon') return { ok: false };
      const rp = room.players.get(playerId);
      if (!rp || !rp.marathonState || !rp.marathonState.currentTarget) return { ok: false };

      const skipped = rp.marathonState.currentTarget;
      // Record clicks taken on this target before skipping — the result
      // screen uses it to place the skip pill at the right path position.
      const skipClicks = Math.max(0, rp.path.length - 1 - skipped.shownAtStep);
      rp.marathonState.events.push({ kind: 'skip', title: skipped.title, clicks: skipClicks });
      rp.marathonState.currentTarget = null;

      await deliverMarathonTarget(room, player.roomCode, playerId, rp);
      return { ok: true };
    }

    case 'play_again': {
      const player = players.get(playerId);
      if (!player) return { ok: false };
      const room = rooms.get(player.roomCode);
      if (!room || room.host !== playerId) return { ok: false };
      // Cancel any leftover marathon end-of-round timer from the prior round.
      // Without this, the SP path below overwrites room.marathon and the
      // stale timer fires later, broadcasting a game_over for the WRONG round.
      clearMarathonTimers(room.marathon);
      room.marathon = null;
      for (const [, p] of room.players) p.marathonState = null;
      if (room.singlePlayer) {
        // Single player: start immediately
        room.manualArticles = null;
        startGameForRoom(room, player.roomCode);
      } else {
        // Multiplayer: go back to lobby for word preview
        room.started = false;
        room.manualArticles = null;
        broadcastToRoom(player.roomCode, { type: 'returned_to_lobby' });
      }
      return { ok: true };
    }

    case 'random_word': {
      const player = players.get(playerId);
      const room = player ? rooms.get(player.roomCode) : null;
      // Use viewRange from message (SP setup) or from room (MP lobby)
      let viewRange = room?.viewRange || null;
      if (!viewRange) viewRange = parseViewRange(msg.viewRange);
      const lang = normalizeLang(msg.lang);

      // Pool path: single titles mined from pool pairs (dedup, range-filtered,
      // with a sliding window of this player's last N picks excluded so rapid
      // clicks don't repeat). Instant, no Wikipedia calls, no rate limit.
      const excluded = getRecentPicks(playerId);
      const poolWord = pickWordFromPool(lang, viewRange, excluded);
      if (poolWord) {
        rememberPick(playerId, poolWord);
        return { ok: true, word: poolWord };
      }

      const articles = await getGoodRandomArticles(1, viewRange, lang);
      if (articles.length > 0) {
        return { ok: true, word: articles[0] };
      }
      return { ok: false, cooldown: true };
    }

    case 'set_articles': {
      const player = players.get(playerId);
      if (!player) return { ok: false };
      const room = rooms.get(player.roomCode);
      if (!room || room.host !== playerId) return { ok: false, error: 'Only host can set articles' };
      if (room.started) return { ok: false, error: 'Cannot change articles during game' };
      // Store manual articles: { origin, destination } for classic or { targets: [a,b,c] } for tri
      const origin = msg.origin;
      const destination = msg.destination;
      const targets = Array.isArray(msg.targets) ? msg.targets : null;
      if (origin !== undefined && origin !== '' && !isValidArticle(origin)) return { ok: false, error: 'Invalid origin' };
      if (destination !== undefined && destination !== '' && !isValidArticle(destination)) return { ok: false, error: 'Invalid destination' };
      if (targets && !targets.every(t => t === '' || isValidArticle(t))) return { ok: false, error: 'Invalid target' };
      if (safeModeOn(room)) {
        const bad = firstExplicitTitle([origin, destination, ...(targets || [])]);
        if (bad) return { ok: false, error: SAFE_MODE_ARTICLE_ERROR(bad) };
      }
      room.manualArticles = {
        origin: origin || undefined,
        destination: destination || undefined,
        targets: targets || undefined,
      };
      // Broadcast update to all players
      broadcastToRoom(player.roomCode, {
        type: 'articles_updated',
        manualArticles: room.manualArticles,
      });
      return { ok: true };
    }

    case 'update_daily_name': {
      // Late name update — fires after the result screen prompts the user.
      // Allows updating only the entry tied to this player's anonId.
      const player = players.get(playerId);
      if (!player) return { ok: false };
      const room = rooms.get(player.roomCode);
      if (!room || !room.daily || !room.dailyAnonId || !room.dailyMeta) {
        return { ok: false, error: 'No active daily room' };
      }
      const newName = cleanPlayerName(msg.name, 'Anonymous', MAX_NAME_LEN);
      room.dailyName = newName;
      const board = dailyLeaderboards.get(room.dailyMeta.date);
      if (board) {
        const entry = board.find(e => e.anonId === room.dailyAnonId);
        if (entry) { entry.name = newName; persistDailyName(room.dailyMeta.date, entry); }
      }
      return { ok: true };
    }

    case 'start_daily': {
      // Daily challenge: same A→B for everyone today, classic mode, locked
      // to today's puzzle (client-supplied origin/destination ignored).
      const daily = getDailyChallenge();
      if (!daily) return { ok: false, error: 'Daily challenge not available' };
      // No-op if already warm; runs once per (date, server-process).
      warmDailyLinkCaches(daily);
      const code = generateRoomCode();
      const name = cleanPlayerName(msg.name, 'Anonymous', MAX_NAME_LEN);
      // Stable per-browser identity for leaderboard dedup. Without a valid one
      // (a tab still on an old page sends an old id) the game runs under a
      // one-time id: the result counts, but the row is not marked "(you)".
      const anonId = validAnonId(msg.anonId) || `v2-${crypto.randomBytes(16).toString('hex')}`;
      // Country detection runs in the background — don't block the game start
      // on a geo lookup. The result lands on the room before game_over fires
      // (typical games last >1s, lookup completes in <1.5s).
      const country = req ? await Promise.race([
        getCountryForReq(req),
        new Promise(r => setTimeout(() => r(null), COUNTRY_LOOKUP_TIMEOUT_MS)),
      ]).catch(() => null) : null;
      const player = players.get(playerId);
      if (player) {
        if (player.roomCode) removeFromRoom(playerId, player.roomCode);
        player.name = name;
        player.roomCode = code;
      }
      const room = initRoom(code, playerId, name, 'en');
      room.singlePlayer = true;
      room.daily = true;
      room.dailyMeta = { date: daily.date, dailyNumber: daily.dailyNumber };
      room.dailyAnonId = anonId;
      room.dailyName = name;
      room.dailyRun = { key: `${daily.date}|${anonId}`, row: null };
      room.dailyCountry = country; // null if undetectable; client just hides flag
      room.mode = 'classic';
      // Lock to "all articles" difficulty — daily must be identical for all
      // players, so we pin to the most permissive viewRange.
      room.viewRange = parseViewRange(null);
      room.manualArticles = { origin: daily.origin, destination: daily.destination };
      rooms.set(code, room);
      sendSSE(playerId, {
        type: 'room_created', code, playerId, singlePlayer: true, lang: 'en',
        daily: true, dailyMeta: room.dailyMeta,
      });
      startGameForRoom(room, code);
      return { ok: true, code, daily: room.dailyMeta };
    }

    case 'start_single': {
      // Safe mode: refuse adult titles before anything is set up, so the
      // player keeps their current state and can pick again.
      if (msg.safeMode) {
        const bad = firstExplicitTitle([msg.origin, msg.destination, ...(Array.isArray(msg.targets) ? msg.targets : [])]);
        if (bad) return { ok: false, error: SAFE_MODE_ARTICLE_ERROR(bad) };
      }
      const code = generateRoomCode();
      const name = cleanPlayerName(msg.name, 'Single Player', MAX_NAME_LEN);
      const lang = normalizeLang(msg.lang);
      const player = players.get(playerId);
      if (player) {
        if (player.roomCode) removeFromRoom(playerId, player.roomCode);
        player.name = name;
        player.roomCode = code;
      }
      const room = initRoom(code, playerId, name, lang);
      room.singlePlayer = true;
      room.safeMode = !!msg.safeMode;
      // Apply mode and difficulty from client
      room.mode = msg.mode === 'tri' ? 'tri' : msg.mode === 'marathon' ? 'marathon' : 'classic';
      const parsedRange = parseViewRange(msg.viewRange);
      if (parsedRange) room.viewRange = parsedRange;
      // Marathon mode: accept duration override from client.
      if (room.mode === 'marathon' && MARATHON_DURATIONS_MS[msg.duration]) {
        room.marathonDurationKey = msg.duration;
      }
      // Apply manual articles if provided (validated). Marathon generates
      // all words server-side so it doesn't accept manual input.
      if (msg.mode === 'classic' || !msg.mode) {
        const o = msg.origin, d = msg.destination;
        const validO = o && isValidArticle(o);
        const validD = d && isValidArticle(d);
        if (validO && validD) {
          room.manualArticles = { origin: o, destination: d };
        } else if (validO) {
          room.manualArticles = { origin: o };
        } else if (validD) {
          room.manualArticles = { destination: d };
        }
      } else if (msg.mode === 'tri' && Array.isArray(msg.targets) && msg.targets.length === 3) {
        if (msg.targets.every(t => isValidArticle(t))) {
          room.manualArticles = { targets: msg.targets };
        }
      }
      rooms.set(code, room);
      sendSSE(playerId, { type: 'room_created', code, playerId, singlePlayer: true, lang });
      sendSSE(playerId, safeModeMessage(room));
      startGameForRoom(room, code);
      return { ok: true, code };
    }

    case 'set_lang': {
      // Only tabs opened before the language picker was removed send this.
      // A room's lang is always normalizeLang(...) === 'en', so there is
      // nothing to change. Reply ok and broadcast nothing: the old client only
      // switches language on a lang_changed broadcast, so it stays on English.
      return { ok: true };
    }

    case 'give_up_vote': {
      const player = players.get(playerId);
      if (!player) return { ok: false };
      const room = rooms.get(player.roomCode);
      // 'not_started' is silent in the client: a daily surrender queued behind
      // the winning click lands here, and needs no error toast.
      if (!room || !room.started) return { ok: false, error: 'not_started' };
      // Marathon has no surrender — the round ends on the timer. Reject any
      // stale/malicious give_up_vote so finalizeGiveUp doesn't broadcast a
      // non-marathon-shaped game_over for a marathon room AND leave the
      // marathon end-of-round timer scheduled.
      if (room.mode === 'marathon') return { ok: false, error: 'Marathon has no surrender' };

      // Add vote
      room.giveUpVotes.add(playerId);

      // Broadcast vote status to all players
      broadcastToRoom(player.roomCode, {
        type: 'give_up_update',
        voted: room.giveUpVotes.size,
        total: room.players.size,
      });

      // Check if all players voted to give up
      if (room.giveUpVotes.size >= room.players.size) {
        finalizeGiveUp(room, player.roomCode, arrivedAt);
      }
      return { ok: true };
    }

    case 'end_round': {
      // Host ends a classic/tri round for everyone. The surrender vote needs
      // every player, so one idle or AFK player in a big room could stall it
      // forever; this gives the host a way out (same result as a unanimous
      // surrender: game_over with gaveUp, no winner).
      const player = players.get(playerId);
      if (!player) return { ok: false };
      const room = rooms.get(player.roomCode);
      if (!room || !room.started) return { ok: false, error: 'Game not in progress' };
      if (room.host !== playerId) return { ok: false, error: 'Only host can end the round' };
      if (room.mode === 'marathon') return { ok: false, error: 'Marathon ends on the timer' };
      logEvent('round_ended_by_host', { roomCode: player.roomCode, playerCount: room.players.size, voted: room.giveUpVotes.size });
      finalizeGiveUp(room, player.roomCode, arrivedAt);
      return { ok: true };
    }

    case 'back_to_lobby': {
      const player = players.get(playerId);
      if (!player) return { ok: false };
      const room = rooms.get(player.roomCode);
      if (!room) return { ok: false };
      // Host-only — guests sending this should not be able to reset the room.
      // Mirrors the existing `play_again` host check (around line ~2190).
      if (room.host !== playerId) return { ok: false, error: 'Only host can return to lobby' };

      // Reset room state but keep players connected
      room.started = false;
      room.startTime = null;
      room.raceStartTime = null;
      room.winner = null;
      room.pair = null;
      room.triple = null;
      room.giveUpVotes.clear();
      room.destData = null;
      // Cancel the marathon end-of-round timer if it was scheduled — otherwise
      // it fires later and broadcasts a stale `game_over` to the lobby.
      clearMarathonTimers(room.marathon);
      room.marathon = null;
      for (const [, p] of room.players) {
        Object.assign(p, { path: [], steps: [], finished: false, finishTime: null, visited: [], distances: [] });
        // Clear per-player marathon state so a stale `mk_request_next` from a
        // racing client hits a clean slate.
        p.marathonState = null;
      }

      // Broadcast lobby state
      broadcastToRoom(player.roomCode, {
        type: 'returned_to_lobby',
        mode: room.mode,
      });
      return { ok: true };
    }

    default:
      return { ok: false, error: 'Unknown action' };
  }
}

// End a started game as "gave up". Shared between the explicit give_up_vote
// path and the disconnect path (where a leaving player can tip remaining
// voters over the threshold).
function finalizeGiveUp(room, roomCode, at) {
  const results = [...room.players.entries()].map(([id, p]) => ({
    id, name: p.name, path: p.path,
    finished: p.finished, time: p.finishTime,
    isWinner: false,
    visited: p.visited,
    distances: p.distances || [],
  }));
  if (room.daily) submitDailyToLeaderboard(room, true, at);
  broadcastToRoom(roomCode, {
    type: 'game_over',
    gaveUp: true,
    results,
    mode: room.mode,
    // Guard against `room.triple` being null when surrender fires before
    // generation completes (Wikipedia error path can leave started=false +
    // triple=null). Avoids "Cannot read properties of null" throws.
    targets: room.mode === 'tri' ? (room.triple?.targets || null) : null,
    daily: !!room.daily,
    dailyMeta: room.dailyMeta || null,
  });
  recordRoomEvent(room, roomCode, 'game_over', { mirror: true, mode: room.mode, lang: room.lang || DEFAULT_LANG, meta: { gaveUp: true, ...gameFlags(room) } });
  logEvent('game_over', {
    roomCode,
    mode: room.mode,
    lang: room.lang || DEFAULT_LANG,
    gaveUp: true,
    winnerId: null,
    durationMs: room.startTime ? Date.now() - room.startTime : null,
    results: results.map(r => ({
      playerId: r.id, name: r.name,
      steps: r.path.length - 1,
    })),
  });
  room.started = false;
  // Defensive: keep the "every teardown clears marathon timers" invariant so a
  // deferred-clock fallback can't outlive the round (no-op for non-marathon and
  // currently unreachable for marathon, but cheap insurance if that changes).
  clearMarathonTimers(room.marathon);
}

function handleDisconnect(playerId) {
  const player = players.get(playerId);
  if (!player) return;
  const roomCode = player.roomCode;
  players.delete(playerId);
  // Release their recent-picks + rate-limit memory so the maps don't grow forever.
  recentPicks.delete(playerId);
  actionBuckets.delete(playerId);

  if (!roomCode) return;
  removeFromRoom(playerId, roomCode);
}

// Take a player out of a room: on disconnect, and before they create or start
// another one. start_single, start_daily and create_room used to just point
// player.roomCode at the new room, so every "Play again" in single player left
// the old room behind with its member count stuck at one, never deleted, with
// its distance caches (thousands of titles) in memory for the life of the
// process. join_room had this logic inline; it is shared now.
function removeFromRoom(playerId, roomCode) {
  const room = rooms.get(roomCode);
  if (!room) return;
  room.players.delete(playerId);
  // Remove their give-up vote too — otherwise a stale vote against a now-
  // shrunken player count could falsely meet the threshold (e.g. A votes,
  // A disconnects, B votes → 2/2 ends game even though C never voted).
  room.giveUpVotes?.delete(playerId);

  if (room.players.size === 0) {
    // Drop any live marathon timer before GC so it doesn't fire against a
    // deleted room (noop in practice but keeps the process clean under load).
    clearMarathonTimers(room.marathon);
    rooms.delete(roomCode);
    console.log(`Room ${roomCode} deleted (empty)`);
    logEvent('room_deleted', { roomCode });
  } else {
    if (room.host === playerId) {
      room.host = room.players.keys().next().value;
    }
    broadcastToRoom(roomCode, {
      type: 'player_list',
      players: [...room.players.entries()].map(([id, p]) => ({ id, name: p.name, color: p.color })),
      host: room.host,
    });
    // If a game is in progress, re-broadcast the (now-smaller) vote ratio.
    // If all remaining players had already voted, the leaver was the
    // holdout — finalize the give-up now instead of waiting.
    if (room.started && room.giveUpVotes) {
      broadcastToRoom(roomCode, {
        type: 'give_up_update',
        voted: room.giveUpVotes.size,
        total: room.players.size,
      });
      if (room.giveUpVotes.size >= room.players.size && room.players.size > 0) {
        finalizeGiveUp(room, roomCode);
      }
    }
  }
}

// ─── HTTP helpers ───
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let done = false;
    req.on('data', chunk => {
      if (done) return;
      body += chunk;
      if (body.length > 1e6) {     // ~1MB cap; tear down so we stop buffering a
        done = true;               // hostile/slow stream after the limit is hit
        req.destroy();
        reject(new Error('Too large'));
      }
    });
    req.on('end', () => { if (!done) resolve(body); });
    req.on('error', reject);
  });
}

// Bounded read for tiny fire-and-forget beacons (/perf). Unlike readBody it
// never rejects or destroys the socket: past `max` chars it stops buffering and
// resolves null, so the endpoint can still answer its 204 (the caller sends
// Connection: close so the rest of an oversized upload is not drained). An
// aborted upload resolves null via 'close' (which follows 'end' on a complete
// request, so it never pre-empts a real body).
function readBeaconBody(req, max) {
  return new Promise(resolve => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => {
      if (body === null) return;
      body += chunk;
      if (body.length > max) { body = null; resolve(null); }
    });
    req.on('end', () => resolve(body));
    req.on('error', () => resolve(null));
    req.on('close', () => resolve(null));
  });
}

// /validate-dest reaches Wikipedia on every call at player priority, so a loop
// of it could starve the click checks (multiplayer clicks then pass the 3 s
// deadline unchecked). Per IP: burst 10, then 1/s. Globally: burst 20, then 5/s.
const validateDestBuckets = new Map(); // ip -> { tokens, last }
const _validateDestGlobal = { tokens: 20, last: 0 };
// The one token bucket for these limits. Keep one definition: a second one of
// the same name silently replaces it. Callers may leave `now` out.
function takeToken(b, max, perSec, now = Date.now()) {
  // Clamped like allowAction: a backwards wall-clock step must not drain tokens.
  if (!b.last) b.last = now;
  b.tokens = Math.min(max, b.tokens + (Math.max(0, now - b.last) / 1000) * perSec);
  b.last = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}
function allowValidateDest(ip) {
  const now = Date.now();
  if (!ip) return takeToken(_validateDestGlobal, 20, 5, now); // unknown address
  let b = validateDestBuckets.get(ip);
  if (!b) {
    if (validateDestBuckets.size > 5000) { const o = validateDestBuckets.keys().next().value; if (o !== undefined) validateDestBuckets.delete(o); }
    b = { tokens: 10, last: now };
    validateDestBuckets.set(ip, b);
  }
  return takeToken(b, 10, 1, now) && takeToken(_validateDestGlobal, 20, 5, now);
}

function cors(res) {
  // Cheap hardening for every response. No CSP or frame-ancestors yet: see the
  // audit notes (inline handlers and possible embeds need checking first).
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Player-Id, X-Csrf-Token');
}

// ─── HTTP Server ───
const server = http.createServer(async (req, res) => {
  // www.wikispeedrun.io → the apex, same path and query. One canonical host for
  // Google and for shared links; the www domain exists only to land here.
  // Railway passes the visitor's Host header through unchanged.
  if ((req.headers.host || '').toLowerCase().split(':')[0] === 'www.wikispeedrun.io') {
    res.writeHead(301, { Location: 'https://wikispeedrun.io' + (req.url.startsWith('/') ? req.url : '/') });
    res.end();
    return;
  }

  const parsed = url.parse(req.url, true);
  cors(res);

  // /multiplayer/ → /multiplayer (301). Only for known page routes, so Google
  // and shared links with a trailing slash don't hit the 404.
  if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/') &&
      pageVariants.has(parsed.pathname.replace(/\/+$/, '')) &&
      (req.method === 'GET' || req.method === 'HEAD')) {
    res.writeHead(301, { Location: parsed.pathname.replace(/\/+$/, '') + (parsed.search || '') });
    res.end();
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Daily leaderboard for a given date (default: today). Public, anonymous,
  // capped at 25 entries. Cache-Control: no-store so each result-screen view
  // gets the freshest standings.
  if (parsed.pathname === '/daily/leaderboard' && req.method === 'GET') {
    res.setHeader('X-Robots-Tag', 'noindex');
    // The date must be a real calendar day, not just the right shape: a
    // "2026-10-00" passes the regex and the lexical clamp below, then makes
    // utcDateStr throw on an Invalid Date inside getLeaderboard. That left
    // the request hanging and counted as an unhandled rejection, and 51 of
    // them in 10s would have restarted the process (recordFatal) with every
    // live game in it. Round-trip through Date so only real days get through.
    let date = utcDateStr();
    const q = parsed.query.date;
    if (q && /^\d{4}-\d{2}-\d{2}$/.test(q)) {
      const d = new Date(q + 'T00:00:00Z');
      if (!isNaN(d) && utcDateStr(d) === q) date = q;
    }
    // Clamp to [launch, today]. Fixed-width YYYY-MM-DD compares lexically, so
    // this is a safe string clamp — and it stops out-of-range dates (no board
    // exists for the future or before launch) from reaching the day-walk.
    const today = utcDateStr();
    if (date > today) date = today;
    else if (date < DAILY_LAUNCH_DATE) date = DAILY_LAUNCH_DATE;
    try {
      // anonId is the player's secret per-browser key: whoever holds it can
      // start a daily as that player (taking their slot for the day) or rename
      // their entry. It is never sent out. The caller says who it is in the
      // X-Anon-Id header and gets `isMe` on its own row instead.
      const caller = validAnonId(req.headers['x-anon-id']);
      const entries = getLeaderboard(date).map(({ anonId, ...pub }) => ({ ...pub, isMe: caller !== null && anonId === caller }));
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ date, entries, count: entries.length }));
    } catch (e) {
      // Never let a board lookup become an unhandled rejection: answer, log.
      console.error('Leaderboard error:', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'leaderboard_unavailable' }));
    }
    return;
  }

  // Client-side error reporting. The browser posts uncaught errors / unhandled
  // rejections here so they land in the same structured Railway logs (and
  // Discord) as server crashes — closing the previously-invisible client blind
  // spot, dependency-free. Per-IP rate-limited, noise-filtered, size-capped, and
  // it never errors back (a logging endpoint must not become a failure source).
  if (parsed.pathname === '/clientlog' && req.method === 'POST') {
    flushGlobalDrops(clientLogGlobal);
    const ipKey = ipLimitKey(req);
    if (ipKey && !allowClientLog(ipKey)) { res.writeHead(429); res.end(); return; }
    let status = 204;
    try {
      // readBody allowed 1 MB per request.
      const raw = await readBeaconBody(req, CLIENTLOG_MAX_BODY);
      if (raw === null) res.setHeader('Connection', 'close');
      const data = JSON.parse(raw);
      const message = String(data.message || '').slice(0, 300);
      if (!isNoiseClientError(message) && !allowGlobal(clientLogGlobal)) {
        status = 429;
      } else if (!isNoiseClientError(message)) {
        const kind = data.kind === 'client_unhandledrejection' ? 'client_unhandledrejection' : 'client_error';
        const info = {
          message,
          stack: data.stack ? String(data.stack).slice(0, 1200) : null,
          source: data.source ? String(data.source).slice(0, 300) : null,
          line: Number.isFinite(data.lineno) ? data.lineno : null,
          path: data.url ? String(data.url).slice(0, 200) : null,
          ua: (req.headers['user-agent'] || '').slice(0, 200),
          build: typeof data.build === 'string' && /^[0-9a-f]{8}$/.test(data.build) ? data.build : null,
        };
        // Someone else's script: logged under its own name, no ping.
        // Positions only mean something against the page we serve now: a tab on
        // another build (or one that sends none) counts as ours.
        if (info.build === pageBuildId && isForeignStack(data.stack, req.headers.host)) {
          logEvent('client_error_foreign', { kind, ...info });
        } else {
          logEvent(kind, info);
          // Dedupe by message + source:line so one recurring client bug pings once.
          notifyDiscord('🟠', kind, `${kind}|${info.message}|${info.source || ''}:${info.line || ''}`,
            `${info.message}\n${info.stack || ''}\n@ ${info.path || '?'} · ${info.ua}`);
        }
      }
    } catch (_) { /* malformed report — ignore, never error a logging endpoint */ }
    res.writeHead(status);
    res.end();
    return;
  }

  // Page-view beacon. Fired client-side on every page load (first-party, so ad
  // blockers don't touch it), this counts EVERY visitor server-side — including
  // bouncers who never start a game and so never open an SSE stream / fire a
  // 'visit'. Public + unauthenticated: per-IP rate-limited, validated, and it
  // never errors back (a logging endpoint must not become a failure source).
  if (parsed.pathname === '/pageview' && req.method === 'POST') {
    flushGlobalDrops(pageviewGlobal);
    const ipKey = ipLimitKey(req);
    if (ipKey && !allowPageview(ipKey)) { res.writeHead(429); res.end(); return; }
    // Accept the beacon but don't record bots — keeps the headcount human.
    if (isBotUA(req.headers['user-agent'])) { res.writeHead(204); res.end(); return; }
    if (ipKey && !underPageviewDailyCap(ipKey)) { res.writeHead(204); res.end(); return; }
    try {
      const raw = await readBeaconBody(req, BEACON_MAX_BODY);
      if (raw === null) res.setHeader('Connection', 'close');
      const data = JSON.parse(raw);
      const visitorId = sanitizeVid(data.vid);
      const gaClientId = sanitizeGaClientId(data.gacid) || visitorId;
      const page = typeof data.page === 'string' ? data.page.slice(0, 200) : null;
      // Where the visitor came from. `ref` is the referring site's hostname
      // only (never a path or query), `src` an explicit ?ref= / ?utm_source=
      // tag. Both are client-supplied, so keep them to a tight charset.
      const ref = typeof data.ref === 'string' && /^[a-z0-9.-]{1,100}$/i.test(data.ref) ? data.ref.toLowerCase() : null;
      const src = typeof data.src === 'string' && /^[a-z0-9_.-]{1,40}$/i.test(data.src) ? data.src.toLowerCase() : null;
      const pvMeta = {};
      if (page) pvMeta.page = page;
      if (ref) pvMeta.ref = ref;
      if (src) pvMeta.src = src;
      // Each self-gates on its own id; recordEvent needs a vid, sendGA4 a clientId.
      // Over the global cap: still 204, just not recorded.
      if ((visitorId || gaClientId) && allowGlobal(pageviewGlobal)) {
        recordEvent('page_view', { visitorId, meta: Object.keys(pvMeta).length ? pvMeta : null });
        sendGA4({ clientId: gaClientId, name: 'page_view', params: {} });
      }
    } catch (_) { /* malformed — ignore, never error a logging endpoint */ }
    res.writeHead(204);
    res.end();
    return;
  }

  // Article-load timing beacon (index.html loadArticle). The browser fetches
  // article HTML straight from Wikipedia, so this is our only view of how long
  // players wait for a page. Logged as one article_load line and nothing else:
  // no Postgres row, no GA4 hit, no Discord ping (unlike /clientlog, which
  // treats everything as client_error). Public + unauthenticated: rate-limited
  // per IP and globally, bots skipped, every field validated, and it always
  // answers 204 — even for reports it drops (counted, see flushPerfDrops).
  if (parsed.pathname === '/perf' && req.method === 'POST') {
    try {
      flushPerfDrops();
      const ipKey = ipLimitKey(req);
      if (!isBotUA(req.headers['user-agent']) && (!ipKey || allowPerf(ipKey))) {
        const body = await readBeaconBody(req, PERF_MAX_BODY);
        if (body === null) res.setHeader('Connection', 'close');
        const entry = body === null ? null : sanitizeArticleLoad(JSON.parse(body));
        if (entry && allowPerfGlobal()) logEvent('article_load', entry);
      }
    } catch (_) { /* malformed — ignore, never error a logging endpoint */ }
    res.writeHead(204);
    res.end();
    return;
  }

  // Backlink validation for the destination word-box (Bug 3): lets the client
  // warn at type-time that an article is too isolated to be a playable target,
  // instead of only finding out after pressing Start. Backed by the same
  // countBacklinks the runtime guardrail uses (redirect-resolving,
  // 7-day cached, fail-open). Outbound load is bounded by the global request
  // limiter; results are cached so repeated checks are cheap. Player priority:
  // someone is typing into the form and waiting on the warning.
  if (parsed.pathname === '/validate-dest' && req.method === 'GET') {
    res.setHeader('X-Robots-Tag', 'noindex');
    // Over the limit: ok:false. The client shows no warning and does not
    // cache the reply (it caches only ok:true), so a real player is never
    // blocked and the next keystroke asks again.
    if (!allowValidateDest(ipLimitKey(req))) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Retry-After': '1' });
      res.end(JSON.stringify({ ok: false, error: 'rate_limited' }));
      return;
    }
    const title = parsed.query.title;
    const lang = normalizeLang(parsed.query.lang);
    if (!title || !isValidArticle(title)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'invalid_title' }));
      return;
    }
    const MIN = 15;
    const count = await withWikiPriority(() => countBacklinks(title, MIN, lang));
    // null = couldn't determine → not sparse (fail open; never block on our hiccup).
    const sparse = count !== null && count < MIN;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true, sparse, count, threshold: MIN }));
    return;
  }

  // Today's daily challenge as JSON. Used by the home screen to show the
  // "Daily Challenge #N: A → B" preview without forcing the client to also
  // know the puzzle pool. Cached for 5 min — same puzzle for 24h, but a
  // shorter cache lets us push a hot-fix to the picker without 24h drag.
  if (parsed.pathname === '/daily') {
    // JSON for the home screen, not a page. Google crawled it and listed it
    // as "Crawled - currently not indexed" (Search Console, Nov 2026).
    res.setHeader('X-Robots-Tag', 'noindex');
    const c = getDailyChallenge();
    if (!c) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'pool_not_loaded' }));
      return;
    }
    // Warm link caches in the background, so the daily starts fast.
    warmDailyLinkCaches(c);
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=300',
    });
    res.end(JSON.stringify(c));
    return;
  }

  // Healthcheck for Railway (and any other uptime probe). Returns 200
  // only when puzzle pools have actually loaded — protects against the
  // edge case where the HTTP server starts listening before the pool
  // load completes (currently synchronous, but cheap insurance if that
  // ever becomes async). Intentionally tiny + unlogged so probe traffic
  // doesn't pollute access logs at 1 req/s.
  if (parsed.pathname === '/health') {
    res.setHeader('X-Robots-Tag', 'noindex');
    const loadedLangs = Object.keys(puzzlePools).filter(l => puzzlePools[l]?.pairs?.length > 0);
    const ready = loadedLangs.length > 0 && !!indexHtmlRaw;
    const body = JSON.stringify({
      status: ready ? 'ok' : 'starting',
      uptime: Math.floor(process.uptime()),
      pools: loadedLangs,
    });
    res.writeHead(ready ? 200 : 503, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end(body);
    return;
  }

  // App document routes: / plus the per-mode SEO pages (see PAGE_ROUTES).
  // Same app, per-route <title>/description/canonical baked in at boot.
  // HEAD gets the same status and headers as GET (Node drops the body itself);
  // uptime monitors and link checkers send HEAD, and it used to fall through
  // to the 404.
  // Invite links (/r/<room code>) serve the home document; the client reads
  // the code from the path and opens the join screen. Codes are 5 hex chars.
  const isInvitePath = /^\/r\/[0-9a-f]{5}\/?$/i.test(parsed.pathname);
  const pageVariant = pageVariants.get(
    (parsed.pathname === '/index.html' || isInvitePath) ? '/' : parsed.pathname
  );
  if (pageVariant && (req.method === 'GET' || req.method === 'HEAD')) {
    // Honor If-None-Match: send 304 instead of re-shipping the body when
    // the client has the same version cached. Saves ~330KB raw / ~65KB br
    // on every revisit within the cache window.
    if (req.headers['if-none-match'] === pageVariant.etag) {
      res.writeHead(304, { 'ETag': pageVariant.etag, 'Cache-Control': 'public, max-age=60, must-revalidate' });
      res.end();
      return;
    }
    // Pick best encoding the client advertises. Brotli > gzip > identity.
    const ae = (req.headers['accept-encoding'] || '').toLowerCase();
    let body, encoding;
    if (ae.includes('br')) { body = pageVariant.br; encoding = 'br'; }
    else if (ae.includes('gzip')) { body = pageVariant.gz; encoding = 'gzip'; }
    else { body = pageVariant.raw; encoding = null; }
    const headers = {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': body.length,
      'ETag': pageVariant.etag,
      // 60s freshness, then mandatory revalidation. Combined with ETag, a
      // returning visitor pays at most a 304 (no body) on stale-revalidate.
      // Short enough that pushed updates reach users within a minute.
      'Cache-Control': 'public, max-age=60, must-revalidate',
      'Vary': 'Accept-Encoding',
    };
    if (encoding) headers['Content-Encoding'] = encoding;
    res.writeHead(200, headers);
    res.end(body);
    return;
  }

  // Self-hosted DOMPurify (see loadPurify). Served from memory with gzip
  // negotiation + ETag, mirroring the index route.
  if (parsed.pathname === '/purify.min.js') {
    if (req.headers['if-none-match'] === purifyEtag) {
      res.writeHead(304, { 'ETag': purifyEtag, 'Cache-Control': 'public, max-age=86400' });
      res.end();
      return;
    }
    const useGz = (req.headers['accept-encoding'] || '').toLowerCase().includes('gzip');
    const body = useGz ? purifyGz : purifyRaw;
    const headers = {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Content-Length': body.length,
      'ETag': purifyEtag,
      'Cache-Control': 'public, max-age=86400',
      'Vary': 'Accept-Encoding',
    };
    if (useGz) headers['Content-Encoding'] = 'gzip';
    res.writeHead(200, headers);
    res.end(body);
    return;
  }

  if (parsed.pathname === '/favicon.svg') {
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' });
    // Guard the stream: an unhandled 'error' on a piped Readable (missing file,
    // permission flip mid-deploy) would otherwise throw and crash the process.
    fs.createReadStream(path.join(__dirname, 'favicon.svg'))
      .on('error', () => { if (!res.headersSent) res.writeHead(500); res.end(); })
      .pipe(res);
    return;
  }

  // favicon.svg rendered at 192px (see index.html). /favicon.ico serves the
  // same PNG: clients that never read <link rel="icon"> ask for it and got 404s.
  if (parsed.pathname === '/favicon.png' || parsed.pathname === '/favicon.ico') {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
    fs.createReadStream(path.join(__dirname, 'favicon.png'))
      .on('error', () => { if (!res.headersSent) res.writeHead(500); res.end(); })
      .pipe(res);
    return;
  }

  // og:image for link-preview cards (iMessage, Slack, WhatsApp, Discord,
  // Twitter, Facebook). Referenced by the <meta property="og:image"> tag
  // in index.html. Kept as a plain route so the URL stays clean and
  // crawler-friendly — no /static/ prefix to remember.
  if (parsed.pathname === '/preview.png') {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
    fs.createReadStream(path.join(__dirname, 'preview.png'))
      .on('error', () => { if (!res.headersSent) res.writeHead(500); res.end(); })
      .pipe(res);
    return;
  }

  // SEO: tell crawlers everything is fair game and point at the sitemap.
  if (parsed.pathname === '/robots.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'public, max-age=86400' });
    res.end(
      'User-agent: *\n' +
      'Allow: /\n' +
      'Disallow: /events\n' +
      'Disallow: /action\n' +
      // POST-only beacons; Googlebot found them in the client JS and logged 404s.
      'Disallow: /perf\n' +
      'Disallow: /pageview\n' +
      'Disallow: /clientlog\n' +
      'Disallow: /r/\n' +
      'Sitemap: https://wikispeedrun.io/sitemap.xml\n'
    );
    return;
  }

  // Sitemap: home + the per-mode SEO pages (PAGE_ROUTES). Distinct indexed
  // URLs are the prerequisite for Google sitelinks under the main result.
  if (parsed.pathname === '/sitemap.xml') {
    res.writeHead(200, { 'Content-Type': 'application/xml', 'Cache-Control': 'public, max-age=86400' });
    const today = SITEMAP_LASTMOD;
    const urls = Object.keys(PAGE_ROUTES).map(route =>
      '  <url>\n' +
      `    <loc>https://wikispeedrun.io${route === '/' ? '/' : route}</loc>\n` +
      `    <lastmod>${today}</lastmod>\n` +
      '    <changefreq>weekly</changefreq>\n' +
      `    <priority>${route === '/' ? '1.0' : '0.8'}</priority>\n` +
      '  </url>\n'
    ).join('');
    res.end(
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
      urls +
      '</urlset>\n'
    );
    return;
  }

  if (parsed.pathname === '/events' && req.method === 'GET') {
    if (shuttingDown) { // a request on a connection that was already open
      res.writeHead(503, { 'Retry-After': '5', 'Connection': 'close' });
      res.end();
      return;
    }
    let playerId = parsed.query.playerId;
    // Persistent per-browser visitor id (see analytics section). Validated;
    // null if absent/malformed. Bound to the player record below so every
    // server-side event can resolve the human behind a session.
    const visitorId = sanitizeVid(parsed.query.vid);
    // GA's own client id, captured client-side only when gtag wasn't blocked.
    // Preferred as the GA4 client_id so non-blocked users stitch to their
    // existing GA identity; falls back to the vid for blocked users.
    const gaClientId = sanitizeGaClientId(parsed.query.gacid) || visitorId;
    // A GENUINE reconnect proves ownership of an existing session with the
    // matching reconnect token — NOT just the playerId, which is broadcast to
    // every room member via player_list/progress and so is public. Rebinding
    // and the capacity bypass both hinge on this: an opponent who only knows
    // your playerId must not be able to take over your SSE handle (and be
    // handed your CSRF token), nor slip past the connection cap.
    let existing = players.get(playerId);
    const isGenuineReconnect = !!(existing && parsed.query.rt && parsed.query.rt === existing.reconnectToken);

    // Capacity cap: any request that will create a NEW players record — a fresh
    // connect OR a known id replayed WITHOUT the right token — counts against
    // the ceiling. Only genuine reconnects bypass it, so a flood replaying
    // known ids can't grow the Map (and its sockets) past the limit.
    if (!isGenuineReconnect && players.size >= MAX_SSE_CONNECTIONS) {
      res.writeHead(503, { 'Content-Type': 'text/plain', 'Retry-After': '10' });
      res.end('Server at capacity — please try again shortly.');
      return;
    }
    const ipKey = ipLimitKey(req);
    if (!isGenuineReconnect && ipKey && sseSessionsFor(ipKey) >= MAX_SSE_PER_IP) {
      if (Date.now() - sseIpCapLoggedAt >= 60_000) {
        sseIpCapLoggedAt = Date.now();
        logEvent('sse_ip_capped', { max: MAX_SSE_PER_IP });
      }
      res.writeHead(503, { 'Content-Type': 'text/plain', 'Retry-After': '10' });
      res.end('Server at capacity — please try again shortly.');
      return;
    }
    if (!isGenuineReconnect && existing) {
      // Known playerId without the matching secret — do NOT touch the real
      // owner's record. Start a brand-new session instead.
      playerId = generatePlayerId();
      existing = undefined;
    }
    // A fresh connect may offer its old id (after a server restart), but only
    // in our own format. Any string used to be accepted: a 2,000-char id with
    // quotes went out in every player_list and broke the race rail's
    // querySelector('[data-pid=...]') for the whole room.
    if (typeof playerId !== 'string' || !/^[0-9a-f]{16}$/.test(playerId)) {
      playerId = generatePlayerId();
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    });
    res.write('\n');

    // Per-session CSRF token. The client stores this in JS memory (never a
    // cookie) and echoes it back on every /action via X-Csrf-Token. An attacker
    // on another origin can't read the EventSource body from the victim's tab,
    // so they cannot forge actions even if they guess a playerId.
    const newCsrfToken = crypto.randomBytes(16).toString('hex');
    const newReconnectToken = crypto.randomBytes(16).toString('hex');
    const connectedAt = Date.now();

    // Reconnect path. Two scenarios both rebind to preserve room state:
    //   (a) Pending grace: SSE dropped, EventSource auto-reconnected within
    //       30s. pendingDisconnects has a timer to cancel.
    //   (b) Proactive recycle: client opened a NEW SSE while the old one is
    //       still technically alive (used to pre-empt platform timeouts like
    //       Railway's 15-min request cap — without this the SSE silently dies
    //       mid-game, EventSource may not reconnect cleanly under tab-bg/
    //       sleep, and the player loses their room).
    // Either way, swap the res handle on the existing player record instead
    // of allocating a fresh one with roomCode=null.
    const pendingTid = pendingDisconnects.get(playerId);
    let activeCsrf = newCsrfToken;
    let activeReconnect = newReconnectToken;
    if (existing) {
      if (pendingTid) {
        clearTimeout(pendingTid);
        pendingDisconnects.delete(playerId);
      }
      // Best-effort close of the old SSE handle. Its req.on('close') will
      // fire but our guard below skips cleanup since cur.res !== oldRes.
      try { existing.res?.end?.(); } catch (_) {}
      existing.res = res;
      // KEEP the existing CSRF + reconnect tokens, don't rotate. During
      // proactive recycle the client may have action requests in flight signed
      // with the old token between opening the new SSE and processing
      // 'connected'. Rotating would 403 those (subtle "lost click" bug).
      activeCsrf = existing.csrfToken;
      activeReconnect = existing.reconnectToken;
      existing.connectedAt = connectedAt;
      // Fill the id bindings only if MISSING — never change an id mid-session, or
      // this browser's events would split across two ids and double-count the
      // human. And do NOT record a 'visit': reconnects (incl. the 10-min
      // proactive recycle) are the same human, not a new one.
      if (visitorId && !existing.visitorId) existing.visitorId = visitorId;
      if (gaClientId && !existing.gaClientId) existing.gaClientId = gaClientId;
      console.log(`SSE reconnected: ${playerId.slice(0, 8)} (room: ${existing.roomCode || 'none'}, mode: ${pendingTid ? 'grace' : 'proactive'})`);
      logEvent('sse_reconnect', { playerId, roomCode: existing.roomCode || null, mode: pendingTid ? 'grace' : 'proactive', totalConnected: players.size });
    } else {
      players.set(playerId, { res, roomCode: null, name: null, csrfToken: newCsrfToken, reconnectToken: newReconnectToken, connectedAt, visitorId, gaClientId, ipKey });
      console.log(`SSE connected: ${playerId.slice(0, 8)} (total: ${players.size})`);
      logEvent('sse_connect', { playerId, totalConnected: players.size });
      // A fresh player record = a new session = one 'visit'. Source of truth in
      // Postgres (keyed by vid); mirrored to GA4 (keyed by gaClientId) so ad-
      // blocked users still register. Each call self-gates on its own id. Skip
      // bots so they don't inflate the headcount.
      if (!isBotUA(req.headers['user-agent'])) {
        recordEvent('visit', { visitorId, playerId });
        sendGA4({ clientId: gaClientId, name: 'visit', params: {} });
      }
    }

    sendSSE(playerId, { type: 'connected', playerId, csrfToken: activeCsrf, reconnectToken: activeReconnect });

    // Resync a rebound player with their room: the roster (host may have
    // changed) and the round boundary they may have missed. `resume` lets the
    // client ignore what it already has.
    if (existing && existing.roomCode) {
      const room = rooms.get(existing.roomCode);
      if (room && room.players.has(playerId)) {
        sendSSE(playerId, {
          type: 'player_list',
          players: [...room.players.entries()].map(([id, p]) => ({ id, name: p.name, color: p.color })),
          host: room.host,
        });
        if (room.started && room.lastGameStart) {
          sendSSE(playerId, { ...room.lastGameStart, resume: true });
          // Marathon: also the clock and the target. A hit or a new target
          // sent into the dropped connection left the client on the old one,
          // where Skip did nothing. Without a target the client asks for one.
          const m = room.mode === 'marathon' && room.marathon;
          const mState = room.players.get(playerId).marathonState;
          if (m && mState) {
            if (m.timerStarted) sendSSE(playerId, { type: 'marathon_clock_start', endsAt: m.endsAt, now: Date.now() });
            sendSSE(playerId, marathonTargetMsg(mState));
          }
        }
        else if (!room.started && room.lastGameOver) sendSSE(playerId, { ...room.lastGameOver, resume: true });
      }
    }

    const keepalive = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': keepalive\n\n');
      }
    }, 15000);

    req.on('close', () => {
      clearInterval(keepalive);
      if (shuttingDown) return; // no grace timers: the process is ending
      // If a newer SSE has already replaced our res handle, do nothing — the
      // close fired because we're the *old* connection getting evicted by a
      // reconnect (see rebind above).
      const cur = players.get(playerId);
      if (cur && cur.res !== res) return;
      const sessionMs = cur?.connectedAt ? Date.now() - cur.connectedAt : null;
      console.log(`SSE disconnected: ${playerId.slice(0, 8)} (grace ${DISCONNECT_GRACE_MS}ms)`);
      logEvent('sse_disconnect', { playerId, roomCode: cur?.roomCode || null, sessionMs });
      // Defer cleanup so a quick auto-reconnect can reattach. If they don't
      // come back in time, run the original teardown.
      const tid = setTimeout(() => {
        // Detached timer: a throw here has no caller to catch it and would route
        // through uncaughtException → 🔴 crash alert. Log it as handled instead.
        try {
          pendingDisconnects.delete(playerId);
          handleDisconnect(playerId);
        } catch (e) {
          logEvent('disconnect_cleanup_error', { playerId, message: e && e.message });
        }
      }, DISCONNECT_GRACE_MS);
      pendingDisconnects.set(playerId, tid);
    });
    return;
  }

  if (parsed.pathname === '/action' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const msg = JSON.parse(body);
      const playerId = req.headers['x-player-id'];
      const csrfToken = req.headers['x-csrf-token'];
      const player = playerId ? players.get(playerId) : null;
      if (!player) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Not connected. Open /events first.' }));
        return;
      }
      if (!csrfToken || csrfToken !== player.csrfToken) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid CSRF token' }));
        return;
      }
      // Late-bind the visitor id from the action body if the SSE connect didn't
      // carry one (e.g. a session opened before this shipped). Connect-time
      // binding stays authoritative; this only fills a gap.
      if (!player.visitorId && msg && msg.vid) {
        const v = sanitizeVid(msg.vid);
        if (v) player.visitorId = v;
      }
      if (!allowAction(playerId)) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' });
        res.end(JSON.stringify({ ok: false, error: 'rate_limited' }));
        return;
      }
      const actionStart = Date.now();
      const result = await handleAction(playerId, msg, req);
      // Click checks are what a player waits on; time them separately.
      if (msg && msg.type === 'navigate') perfSample('navigateMs', Date.now() - actionStart);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result || { ok: true }));
    } catch (e) {
      // Log the full error server-side, but don't leak exception/parse details
      // (which can reveal internals) to the client.
      console.error('Action error:', e);
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'bad_request' }));
    }
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

// ─── Shutdown ───
// A deploy sends SIGTERM. Close the streams so clients reconnect to the new
// process, and get the daily results that are still on their way into the
// database before going.
const SHUTDOWN_HARD_MS = 8000;
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  marathonStockOn = false;
  const hardAt = Date.now() + SHUTDOWN_HARD_MS;
  setTimeout(() => {
    logEvent('shutdown_done', { timedOut: true, dailyWaiting: waitingDailyRows().length, dailyWrites: pendingDailyWrites.size });
    process.exit(0);
  }, SHUTDOWN_HARD_MS);
  const counts = { sessions: players.size, dailyWaiting: waitingDailyRows().length, dailyWrites: pendingDailyWrites.size };
  logEvent('shutdown_start', counts);
  try {
    // A table that never came up: try again now, not after the waits below,
    // which can use up the time. Results so far are only in memory.
    if (dailyLeaderboards.size) initDailyResults();
    const closed = new Promise(r => server.close(r));
    for (const tid of pendingDisconnects.values()) clearTimeout(tid);
    pendingDisconnects.clear();
    for (const p of players.values()) p.res?.end?.();
    // close() waits for keep-alive sockets; drop them as they fall idle, and
    // let a click in flight get its reply first.
    server.closeIdleConnections();
    const sweep = setInterval(() => server.closeIdleConnections(), 50);
    await within(closed, 4000);
    clearInterval(sweep);
    server.closeAllConnections();
    // Daily clicks still queued or being checked get what is left, less the
    // second the writes need.
    await within(dailyChecksDone(), hardAt - Date.now() - 1000);
    releaseDailyWaits();
    await Promise.all(waitingDailyRows());
    if (pgPool) {
      // Let an init that is writing results finish, or try once more if the
      // table never came up: those results are only in memory.
      if (dailyInit || (!dailyResultsReady && dailyLeaderboards.size)) {
        await within(initDailyResults(), Math.max(0, hardAt - Date.now() - 1000));
      }
      clearTimeout(dailyRetryTimer);
      await Promise.all(pendingDailyWrites);
      await within(pgPool.end(), 1000);
    }
    logEvent('shutdown_done', counts);
  } catch (e) {
    logEvent('shutdown_error', { message: e && e.message });
  }
  process.exit(0);
}

const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';

// Only start the HTTP server when run directly. The pool generator imports
// this file to reuse the Wikipedia helpers without opening a port.
if (require.main === module) {
  process.on('SIGTERM', shutdown); // on(), so a second one is ignored
  if (process.env.RAILWAY_ENVIRONMENT || process.env.MARATHON_STOCK) startMarathonStock();
  server.listen(PORT, HOST, () => {
    console.log(`\n  🎮 WikiSpeedrun is running!`);
    console.log(`  Open http://localhost:${PORT} in your browser\n`);
  });
}

// Exports for scripts/generatePool.js (no impact when server is run directly).
module.exports = {
  getRandomPair,
  getRandomTriple,
  getGoodRandomArticles,
  // The pool generator picks its own articles (getRandomPair reads the pool
  // first, so it could never produce a new puzzle) from these.
  getTopViewedArticles,
  validateArticles,
  getPageViews,
  getPageLinks,
  isBadTitle,
  cacheDestination,
  computeDistance,
  resolveRedirect,
  normalizeArticle,
  // Backlink helpers — generatePool.js's sparse-destination guardrail imports
  // getBacklinks; without these exports the require returned undefined and the
  // guardrail silently no-op'd, letting sparse articles (1win, Raindrop_cake)
  // into the pool.
  getBacklinks,
  countBacklinks,
  // Real titles from a link set (its keys are lower case; see addWikiTitle).
  sampleWikiTitles,
  getDailyChallenge,
  HARDCODED_DAILY_BLACKLIST,
  DAILY_MIN_STEADY_VIEWS,
  WIKI_HOSTS,
  DEFAULT_LANG,
  // Marathon scoring (pure — safe to unit test)
  marathonBasePoints,
  marathonCompletionBonus,
  computeMarathonScore,
  MARATHON_DURATIONS_MS,
};
