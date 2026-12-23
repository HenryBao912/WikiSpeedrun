// Shared by the offline browser tests: a private server.js with its outbound
// requests switched off, the browsers to run in, and pass/fail counting.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const playwright = require('playwright');

const ROOT = path.join(__dirname, '..');

// Resolves with the running child, or null if the port is taken.
async function tryPort(port, offline) {
  const child = spawn(process.execPath, ['-r', offline, 'server.js'], {
    cwd: ROOT, env: { ...process.env, PORT: String(port), DATABASE_URL: '', DISCORD_WEBHOOK_URL: '' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  for (let i = 0; !log.includes(`localhost:${port}`); i++) {
    if (log.includes('EADDRINUSE') || child.exitCode !== null || i > 200) {
      child.kill();
      if (log.includes('EADDRINUSE')) return null;
      throw new Error('server did not start:\n' + log);
    }
    await new Promise(r => setTimeout(r, 50));
  }
  return child;
}

async function startServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsr-test-'));
  const offline = path.join(dir, 'offline.js');
  fs.writeFileSync(offline, `
    const https = require('https');
    const { EventEmitter } = require('events');
    const refuse = () => {
      const req = new EventEmitter();
      req.setTimeout = req.write = req.end = () => req;
      req.destroy = () => {};
      process.nextTick(() => req.emit('error', new Error('offline test')));
      return req;
    };
    https.get = https.request = refuse;
    global.fetch = () => Promise.reject(new Error('offline test'));
  `);
  for (let port = 3131; port <= 3139; port++) {
    const child = await tryPort(port, offline);
    if (child) return { port, stop: () => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); } };
  }
  throw new Error('no free port from 3131 to 3139');
}

const open = [];
// Chromium, and WebKit (what iOS uses) when it is installed: desktop, and once
// as an iPhone.
async function engines() {
  const list = [];
  const chromium = await playwright.chromium.launch();
  open.push(chromium);
  list.push({ name: 'chromium', browser: chromium, options: { viewport: { width: 1280, height: 800 } } });
  try {
    const webkit = await playwright.webkit.launch();
    open.push(webkit);
    list.push({ name: 'webkit', browser: webkit, options: { viewport: { width: 1280, height: 800 } } });
    list.push({ name: 'webkit iPhone 13', browser: webkit, options: playwright.devices['iPhone 13'] });
  } catch (e) {
    console.log('webkit not installed: chromium only');
  }
  return list;
}
engines.close = () => Promise.all(open.map(b => b.close()));

function makeChecker() {
  let passed = 0;
  let failed = 0;
  return {
    check(name, ok, detail) {
      if (ok) passed++; else failed++;
      console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : '  ' + JSON.stringify(detail)}`);
    },
    report() {
      console.log(`\n${passed} passed, ${failed} failed`);
      process.exitCode = failed ? 1 : 0;
    },
  };
}

module.exports = { startServer, engines, makeChecker };
