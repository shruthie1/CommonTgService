'use strict';
// Helper for backup.sh. Never prints the Mongo URI, the API key or bot tokens.
//   node bk.cjs cfg <runDir>        fetch the database logins; write dump.yaml, uri and pg_service.conf there (0600)
//   node bk.cjs live <runDir>       exact live doc count per collection -> <runDir>/live.json
//   node bk.cjs compare <runDir>    mongodump counts (dump.log) vs live.json -> counts.json; exit 1 on mismatch
//   node bk.cjs manifest <runDir> <name> <bytes> <sha256> <secs>   -> archives/<name>.manifest.json
//   node bk.cjs alert <text>        one line to the CMS alert channel (ALERT_DRY=1: write to logs/alerts-dry.log)
const fs = require('fs');
const os = require('os');
const path = require('path');

const BASE = process.env.BASE || '/root/tg-archives/mongo-full';
// cms = CMS on VM2, ums = CMS on VM1. Alerts try cms first, so VM3's missed-run check does not need VM1.
const CONFIG_HOSTS = ['https://ums.paidgirls.site', 'https://cms.paidgirls.site'];
const ALERT_HOSTS = ['https://cms.paidgirls.site', 'https://ums.paidgirls.site'];
const ALERT_PATH = '/bots/category/CLIENT_UPDATES/message';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DB = 'tgclients';

function apiKey() {
  if (process.env.UMS_API_KEY) return process.env.UMS_API_KEY;
  const file = path.join(BASE, 'backup.env');
  const line = fs.readFileSync(file, 'utf8').split('\n').find((l) => l.startsWith('API_KEY='));
  if (!line) throw new Error('API_KEY missing in backup.env');
  return line.slice('API_KEY='.length).trim();
}

const redact = (s) => String(s).replace(/mongodb(\+srv)?:\/\/\S+/g, '<uri>');

async function fetchConfig() {
  const errors = [];
  for (const host of CONFIG_HOSTS) {
    try {
      const r = await fetch(`${host}/configuration`, { headers: { 'x-api-key': apiKey() }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const config = await r.json();
      const uri = config.mongodburi;
      if (!/^mongodb(\+srv)?:\/\//.test(uri || '')) throw new Error('config has no mongodburi');
      if (/@(localhost|127\.0\.0\.1)[:/]/.test(uri)) throw new Error('refusing a localhost Mongo URI');
      return { uri, pgUrl: config.ANALYTICS_DB_URL };
    } catch (e) {
      errors.push(`${new URL(host).hostname}: ${redact(e.message)}`);
    }
  }
  throw new Error(`config fetch failed: ${errors.join('; ')}`);
}

// Delivered only when CMS answers a 2xx with body `true` (bots.controller sendMessageByCategory
// returns false when no bot sent it). cms first, then ums; 3 tries each with backoff.
async function sendAlert(text, { tries = 3, backoffMs = 2000 } = {}) {
  const errors = [];
  for (const host of ALERT_HOSTS) {
    for (let i = 1; i <= tries; i++) {
      try {
        const r = await fetch(`${host}${ALERT_PATH}`, {
          method: 'POST', headers: { 'x-api-key': apiKey(), 'content-type': 'application/json' },
          body: JSON.stringify({ message: text }), signal: AbortSignal.timeout(20000),
        });
        const body = (await r.text()).trim();
        if (r.ok && body === 'true') return { host: new URL(host).hostname, status: r.status, body };
        errors.push(`${new URL(host).hostname} HTTP ${r.status} body ${body.slice(0, 40) || '(empty)'}`);
      } catch (e) {
        errors.push(`${new URL(host).hostname} ${e.name}`);
      }
      if (i < tries) await sleep(backoffMs * 2 ** (i - 1));
    }
  }
  throw new Error(`alert not delivered: ${errors.join('; ').slice(0, 400)}`);
}

// libpq service file: keeps the password off argv. No or bad URL: no file, so only the Postgres step fails.
function pgService(url) {
  const u = new URL(url);
  const v = { host: u.hostname, port: u.port || 5432, dbname: u.pathname.slice(1), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), sslmode: 'require' };
  return `[backup]\n${Object.entries(v).map(([k, x]) => `${k}=${x}`).join('\n')}\n`;
}

// The config URI carries readPreference=primary, which beats mongodump's --readPreference flag.
// Measured 2026-12-25 from VM1: primary reads ran at 0.08 MiB/s, secondary reads at 21 MiB/s.
// So the dump URI itself must say secondaryPreferred.
function dumpUri(uri) {
  return /[?&]readPreference=/i.test(uri)
    ? uri.replace(/([?&])readPreference=[^&]*/i, '$1readPreference=secondaryPreferred')
    : `${uri}${uri.includes('?') ? '&' : '?'}readPreference=secondaryPreferred`;
}

function writeSecret(file, text) {
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

async function connect(uri) {
  const { MongoClient } = require('mongodb');
  return MongoClient.connect(uri, { readPreference: 'secondaryPreferred', maxPoolSize: 1, serverSelectionTimeoutMS: 20000 });
}

// Exact counts. estimatedDocumentCount() reads collection metadata, which drifts on a replica and stays wrong:
// stats2 read 222 too low on one secondary, which failed 5 of 6 nights from 2026-12-26 to 12-31.
async function liveCounts(db) {
  const live = {};
  const cols = await db.listCollections({ type: 'collection' }, { nameOnly: true }).toArray();
  for (const c of cols) {
    if (c.name.startsWith('system.')) continue;
    live[c.name] = await db.collection(c.name).countDocuments({}, { maxTimeMS: 120000 });
  }
  return live;
}

function parseDumpLog(text) {
  const counts = {};
  // mongodump 100.20 prints: done dumping `tgclients.users` (123 documents)
  const re = new RegExp(`done dumping \`?${DB}\\.([^\\s\`]+)\`? \\((\\d+) documents?\\)`, 'g');
  for (const m of text.matchAll(re)) counts[m[1]] = Number(m[2]);
  return counts;
}

// Docs can change while the dump runs: allow max(50, 1% of live) per collection.
function compareCounts(dumped, live) {
  const problems = [];
  const collections = {};
  for (const [name, n] of Object.entries(live)) {
    const d = dumped[name];
    collections[name] = { dumped: d ?? null, live: n };
    if (d === undefined) problems.push(`${name} missing from dump`);
    else if (Math.abs(d - n) > Math.max(50, Math.ceil(n * 0.01))) problems.push(`${name} dumped ${d} live ${n}`);
  }
  const extra = Object.keys(dumped).filter((n) => !(n in live));
  if (Object.keys(live).length === 0) problems.push('no live counts');
  const total = Object.values(dumped).reduce((a, b) => a + b, 0);
  return { ok: problems.length === 0, problems, collections, extra, total };
}

// Rows per table in the Postgres dump, or null when this set has none.
function pgInfo(run, name) {
  const file = path.join(BASE, 'archives', `${name}.postgres.sql.gz.gpg`);
  if (!fs.existsSync(file)) return null;
  const rows = fs.readFileSync(path.join(run, 'pg.rows'), 'utf8').split('\n').map((l) => l.split(' ')).filter((p) => p.length === 2);
  return {
    file: path.basename(file), bytes: fs.statSync(file).size, rows: Object.fromEntries(rows.map(([t, n]) => [t, Number(n)])),
    restore: 'gpg -d FILE | gunzip | psql (an empty PostgreSQL 17 database)',
  };
}

async function main() {
  const [cmd, a, ...rest] = process.argv.slice(2);
  if (cmd === 'cfg') {
    const { uri, pgUrl } = await fetchConfig();
    writeSecret(path.join(a, 'uri'), uri);
    writeSecret(path.join(a, 'dump.yaml'), `uri: ${JSON.stringify(dumpUri(uri))}\n`);
    try { writeSecret(path.join(a, 'pg_service.conf'), pgService(pgUrl)); } catch { console.log('cfg: no usable Postgres URL'); }
    console.log('cfg ok');
  } else if (cmd === 'live') {
    const m = await connect(fs.readFileSync(path.join(a, 'uri'), 'utf8').trim());
    try {
      const live = await liveCounts(m.db(DB));
      fs.writeFileSync(path.join(a, 'live.json'), JSON.stringify(live));
      console.log(`live ok: ${Object.keys(live).length} collections`);
    } finally {
      await m.close();
    }
  } else if (cmd === 'compare') {
    const dumped = parseDumpLog(fs.readFileSync(path.join(a, 'dump.log'), 'utf8'));
    // No live.json = the live counts could not be read. counts.json is still written: the manifest needs it.
    const liveFile = path.join(a, 'live.json');
    const live = fs.existsSync(liveFile) ? JSON.parse(fs.readFileSync(liveFile, 'utf8')) : {};
    const r = compareCounts(dumped, live);
    fs.writeFileSync(path.join(a, 'counts.json'), JSON.stringify(r));
    if (!r.ok) {
      console.log(r.problems.slice(0, 8).join('; '));
      process.exit(1);
    }
    console.log(`counts ok: ${Object.keys(r.collections).length} collections, ${r.total} docs${r.extra.length ? `, extra: ${r.extra.join(',')}` : ''}`);
  } else if (cmd === 'manifest') {
    const [name, bytes, sha256, secs] = rest;
    const c = JSON.parse(fs.readFileSync(path.join(a, 'counts.json'), 'utf8'));
    const ver = fs.existsSync(path.join(a, 'tools.txt')) ? fs.readFileSync(path.join(a, 'tools.txt'), 'utf8').trim() : undefined;
    const manifest = {
      name, file: `${name}.archive.gz.gpg`, db: DB, created_utc: new Date().toISOString(), host: os.hostname(),
      bytes: Number(bytes), sha256, duration_s: Number(secs), format: 'mongodump --archive | gzip | gpg (public key)',
      restore: 'gpg -d FILE | gunzip | mongorestore --archive --nsInclude=tgclients.*', tools: ver,
      postgres: pgInfo(a, name), total_docs: c.total, count_check: c.ok ? 'ok' : c.problems, collections: c.collections,
    };
    const out = path.join(BASE, 'archives', `${name}.manifest.json`);
    fs.writeFileSync(out + '.tmp', JSON.stringify(manifest, null, 1), { mode: 0o600 });
    fs.renameSync(out + '.tmp', out);
    console.log(`manifest ok: ${path.basename(out)}`);
  } else if (cmd === 'alert') {
    const text = String(a || '').slice(0, 600);
    if (process.env.ALERT_DRY === '1') {
      fs.mkdirSync(path.join(BASE, 'logs'), { recursive: true });
      fs.appendFileSync(path.join(BASE, 'logs', 'alerts-dry.log'), `${new Date().toISOString()} ${text}\n`);
      console.log('alert (dry) written');
      return;
    }
    const r = await sendAlert(text);
    console.log(`alert delivered via ${r.host} (HTTP ${r.status}, body ${r.body})`);
  } else {
    throw new Error('usage: bk.cjs cfg|live|compare|manifest|alert');
  }
}

module.exports = { fetchConfig, pgService, sendAlert, dumpUri, liveCounts, parseDumpLog, compareCounts, redact };
if (require.main === module) {
  main().catch((e) => {
    console.error(`bk.cjs error: ${redact(e && e.message)}`);
    process.exit(1);
  });
}
