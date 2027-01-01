'use strict';
// Telegram copy of an ENCRYPTED backup file.
//   node tg-upload.cjs upload <file.gz.gpg> <uriFile>    -> <name>.telegram.json next to the file
//   (Mongo: NAME.archive.gz.gpg -> NAME.telegram.json; Postgres: NAME.postgres.sql.gz.gpg -> NAME.postgres.telegram.json)
//   node tg-upload.cjs download <name.telegram.json> <outFile>   (Mongo URI fetched like bk.cjs cfg)
// Exit 0 ok, 3 no usable bot, 1 any other failure.
//
// Bots: Mongo `bots`, category DB_BACKUPS, usable = the same rule as CommonTgService
// src/components/bots/bots.service.ts isSelectable(): lifecycle 'active_verified' (a legacy row
// with no lifecycle counts when status is not 'inactive'), with a token and a channelId.
// A file_id works only for the bot that received it (Bot API "Sending files"). So each part's
// channel message_id is stored too. A download with another bot forwards that message inside the
// channel, takes the new file_id, downloads it with getFile (20 MB limit), then deletes the copy.
// Tokens never go to argv or logs; error text is redacted.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const API = process.env.TG_API_BASE || 'https://api.telegram.org';
const PART_BYTES = 18 * 1024 * 1024; // under the 19 MB rule and the 20 MB getFile limit
const MAX_TRIES = 5;
const MAX_RETRY_AFTER_S = 600;
const CATEGORY = 'DB_BACKUPS';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
let tokens = [];
const redact = (s) => tokens.reduce((t, k) => t.split(k).join('***'), String(s)).replace(/bot\d+:[\w-]+/g, 'bot***');
const say = (s) => console.log(redact(s));

class NoBotsError extends Error {}

function usableBot(b) {
  const lifecycle = b.lifecycle || (b.status !== 'inactive' ? 'active_verified' : 'legacy_inactive');
  return lifecycle === 'active_verified' && !!b.token && !!b.channelId;
}

async function loadBots(uri) {
  const { MongoClient } = require('mongodb');
  const m = await MongoClient.connect(uri, { readPreference: 'secondaryPreferred', maxPoolSize: 1, serverSelectionTimeoutMS: 20000 });
  try {
    const rows = await m.db('tgclients').collection('bots')
      .find({ category: CATEGORY }, { projection: { token: 1, username: 1, channelId: 1, lifecycle: 1, status: 1, lastUsed: 1 } })
      .sort({ lastUsed: 1 }).toArray();
    return rows.filter(usableBot).map((b) => ({ token: b.token, username: b.username, channelId: String(b.channelId) }));
  } finally {
    await m.close();
  }
}

// One Bot API call with retries: 429 waits retry_after, 5xx and network errors back off. Max 5 tries.
async function call(bot, method, makeBody) {
  for (let i = 1; i <= MAX_TRIES; i++) {
    let res;
    let j;
    try {
      const body = makeBody();
      const isForm = body instanceof FormData;
      res = await fetch(`${API}/bot${bot.token}/${method}`, {
        method: 'POST', body: isForm ? body : JSON.stringify(body),
        headers: isForm ? undefined : { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(180000),
      });
      j = await res.json();
    } catch (e) {
      if (i === MAX_TRIES) throw new Error(`${method}: network ${e.name}`);
      await sleep(1000 * 2 ** (i - 1));
      continue;
    }
    if (j.ok) return j.result;
    const ra = Number(j.parameters && j.parameters.retry_after);
    if (res.status === 429 && ra > 0 && ra <= MAX_RETRY_AFTER_S && i < MAX_TRIES) {
      say(`${method} @${bot.username}: 429, waiting ${ra}s (try ${i})`);
      await sleep(ra * 1000);
      continue;
    }
    if (res.status >= 500 && i < MAX_TRIES) {
      await sleep(1000 * 2 ** (i - 1));
      continue;
    }
    throw new Error(`${method}: HTTP ${res.status} ${String(j.description || '').slice(0, 120)}`);
  }
  throw new Error(`${method}: gave up after ${MAX_TRIES} tries`);
}

async function withFailover(bots, what, fn) {
  const errors = [];
  for (const bot of bots) {
    try {
      return await fn(bot);
    } catch (e) {
      errors.push(`@${bot.username}: ${e.message}`);
      say(`${what} failed with @${bot.username}: ${e.message}`);
    }
  }
  throw new Error(`${what} failed with every bot: ${errors.join(' | ').slice(0, 400)}`);
}

/** When the backup was taken, in IST, from its file name (tgclients-YYYYMMDDTHHMMSSZ...). */
function takenAt(fileName) {
  const m = /(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/.exec(fileName);
  const d = m ? new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6])) : new Date();
  const ist = new Date(d.getTime() + 330 * 60000);
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][ist.getUTCMonth()];
  const h = ist.getUTCHours();
  return {
    day: ist.toISOString().slice(0, 10),
    text: `${ist.getUTCDate()} ${month} ${ist.getUTCFullYear()}, ${h % 12 || 12}:${String(ist.getUTCMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`,
  };
}

const stem = (file) => file.replace(/\.(archive|sql)\.gz\.gpg$/, '');
const isPostgres = (file) => /\.postgres\.sql\.gz\.gpg$/.test(file);
const label = (fileName) => (isPostgres(fileName) ? 'Payments-backup' : 'DB-backup');
const partName = (fileName, i, n) => `${label(fileName)}-${takenAt(fileName).day}-part-${i}-of-${n}.gpg`;

/** Record and collection totals from the manifest next to the backup. Missing manifest: leave the line out. */
function readCounts(file) {
  try {
    const m = JSON.parse(fs.readFileSync(stem(file) + '.manifest.json', 'utf8'));
    const collections = Object.keys(m.collections).length;
    return collections && Number.isFinite(m.total_docs) ? { records: m.total_docs, collections } : null;
  } catch {
    return null;
  }
}

function summaryCaption(record, counts) {
  const n = record.parts.length;
  return [
    `✅ <b>${isPostgres(record.file) ? 'Payments and history backup' : 'Database backup'}: ${takenAt(record.file).text}</b>`,
    '',
    ...(counts ? [`Saved: ${counts.records.toLocaleString('en-US')} records, ${counts.collections} collections`] : []),
    `Size: ${Math.round(record.bytes / 1e6)} MB, in the ${n} file${n === 1 ? '' : 's'} above`,
    'Copies: VM1, VM3 and this channel',
    '',
    'Nothing to do. Please do not delete these files. They are locked and open only with the backup key.',
  ].join('\n');
}

async function upload(file, bots) {
  if (!bots.length) throw new NoBotsError('no usable DB_BACKUPS bot');
  tokens = bots.map((b) => b.token);
  const data = fs.readFileSync(file);
  const fileName = path.basename(file);
  const n = Math.ceil(data.length / PART_BYTES);
  const parts = [];
  for (let i = 0; i < n; i++) {
    const buf = data.subarray(i * PART_BYTES, Math.min(data.length, (i + 1) * PART_BYTES));
    const name = partName(fileName, i + 1, n);
    const partSha = sha256(buf);
    const part = await withFailover(bots, `send ${name}`, async (bot) => {
      const msg = await call(bot, 'sendDocument', () => {
        const fd = new FormData();
        fd.append('chat_id', bot.channelId);
        fd.append('caption', `Part ${i + 1} of ${n}`);
        fd.append('disable_notification', 'true');
        fd.append('document', new Blob([buf]), name);
        return fd;
      });
      if (!msg || !msg.document || !msg.document.file_id) throw new Error('reply has no document');
      return { name, bytes: buf.length, sha256: partSha, chat_id: bot.channelId, message_id: msg.message_id, file_id: msg.document.file_id, bot: bot.username };
    });
    parts.push(part);
    say(`sent ${name} (${buf.length} bytes) via @${part.bot} message ${part.message_id}`);
  }
  const record = {
    file: fileName, date: new Date().toISOString(), bytes: data.length, sha256: sha256(data), chat_id: parts[0].chat_id,
    parts: parts.map(({ name, bytes, sha256: s, chat_id, message_id, file_id, bot }) => ({ name, bytes, sha256: s, chat_id, message_id, file_id, bot })),
  };
  // People read the caption. The attached JSON is what the restore tool needs if both VMs are lost.
  const caption = summaryCaption(record, readCounts(file));
  const manifestMsg = await withFailover(bots, 'summary message', (bot) => call(bot, 'sendDocument', () => {
    const fd = new FormData();
    fd.append('chat_id', bot.channelId);
    fd.append('caption', caption);
    fd.append('parse_mode', 'HTML');
    fd.append('disable_notification', 'true');
    fd.append('document', new Blob([JSON.stringify(record, null, 1)]), `${label(fileName)}-${takenAt(fileName).day}-restore-info.json`);
    return fd;
  }));
  record.manifest_message_id = manifestMsg.message_id;
  const out = stem(file) + '.telegram.json';
  fs.writeFileSync(out + '.tmp', JSON.stringify(record, null, 1), { mode: 0o600 });
  fs.renameSync(out + '.tmp', out);
  say(`telegram ok: ${n} parts, manifest message ${record.manifest_message_id}, ${path.basename(out)}`);
  return record;
}

async function fetchPart(bot, part) {
  let fileId = part.bot === bot.username ? part.file_id : null;
  let forwarded = null;
  try {
    let info = null;
    if (fileId) info = await call(bot, 'getFile', () => ({ file_id: fileId })).catch(() => null);
    if (!info) {
      forwarded = await call(bot, 'forwardMessage', () => ({ chat_id: part.chat_id, from_chat_id: part.chat_id, message_id: part.message_id, disable_notification: true }));
      if (!forwarded.document) throw new Error(`message ${part.message_id} has no document`);
      fileId = forwarded.document.file_id;
      info = await call(bot, 'getFile', () => ({ file_id: fileId }));
    }
    const r = await fetch(`${API}/file/bot${bot.token}/${info.file_path}`, { signal: AbortSignal.timeout(180000) });
    if (!r.ok) throw new Error(`file download HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    if (sha256(buf) !== part.sha256) throw new Error(`${part.name} sha256 mismatch`);
    return buf;
  } finally {
    if (forwarded) {
      await call(bot, 'deleteMessage', () => ({ chat_id: part.chat_id, message_id: forwarded.message_id }))
        .catch((e) => say(`could not delete forwarded copy ${forwarded.message_id}: ${e.message}`));
    }
  }
}

async function download(recordFile, outFile, bots) {
  if (!bots.length) throw new NoBotsError('no usable DB_BACKUPS bot');
  tokens = bots.map((b) => b.token);
  const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
  const tmp = `${outFile}.part`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  const h = crypto.createHash('sha256');
  try {
    for (const part of record.parts) {
      const buf = await withFailover(bots, `fetch ${part.name}`, (bot) => fetchPart(bot, part));
      fs.writeSync(fd, buf);
      h.update(buf);
      say(`got ${part.name}`);
    }
  } catch (e) {
    fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  fs.closeSync(fd);
  const got = h.digest('hex');
  if (got !== record.sha256) {
    fs.rmSync(tmp, { force: true });
    throw new Error('rebuilt file sha256 does not match the record');
  }
  fs.renameSync(tmp, outFile);
  say(`download ok: ${record.parts.length} parts, sha256 ${got}`);
  return got;
}

async function main() {
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === 'upload') {
    await upload(a, await loadBots(fs.readFileSync(b, 'utf8').trim()));
  } else if (cmd === 'download') {
    const { fetchConfig } = require('./bk.cjs');
    await download(a, b, await loadBots((await fetchConfig()).uri));
  } else {
    throw new Error('usage: tg-upload.cjs upload <file> <uriFile> | download <record.json> <outFile>');
  }
}

module.exports = { summaryCaption, takenAt, readCounts, partName, upload, download, usableBot, PART_BYTES, NoBotsError };
if (require.main === module) {
  main().catch((e) => {
    console.error(`tg-upload error: ${redact(e && e.message).replace(/mongodb(\+srv)?:\/\/\S+/g, '<uri>')}`);
    process.exit(e instanceof NoBotsError ? 3 : 1);
  });
}
