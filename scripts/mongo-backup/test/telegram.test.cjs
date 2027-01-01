'use strict';
// Uploader/downloader against a local fake Bot API. Run: node test/telegram.test.cjs
// The fake keeps file_ids per bot (as Telegram does), supports sendDocument, sendMessage,
// forwardMessage, getFile, file download and deleteMessage, and can inject 429 / 401 / bad bytes.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');

const CHAT = '-100777';
const BOTS = {
  'T1:dead': { username: 'dead_bot', dead: true },
  'T2:one': { username: 'one_bot', rate429: 1 },
  'T3:two': { username: 'two_bot' },
  'T4:busy': { username: 'busy_bot', rate429: 99 },
  // real token shape; this fake bot puts its own token in the error text, as proxies and some errors do
  '7012345678:AAHf3kX9-q_ZrT8LmN2pQwErTyUiOpAsDfG': { username: 'leaky_bot', leak: true },
};
const state = { msgs: new Map(), files: new Map(), nextMsg: 100, deleted: [], calls: [], corruptOnce: null, waits: [] };

function fileFor(botTok, data) {
  const id = `${BOTS[botTok].username}-${crypto.randomBytes(4).toString('hex')}`;
  state.files.set(id, { bot: botTok, data });
  return id;
}

const server = http.createServer(async (req, res) => {
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const fm = req.url.match(/^\/file\/bot([^/]+)\/(.+)$/);
  if (fm) {
    const f = state.files.get(decodeURIComponent(fm[2]).replace(/^documents\//, ""));
    if (!f || f.bot !== fm[1]) return send(404, { ok: false });
    let data = f.data;
    if (state.corruptOnce === fm[1]) { state.corruptOnce = null; data = Buffer.concat([data.subarray(0, 10), Buffer.from('X'), data.subarray(11)]); }
    res.writeHead(200); return res.end(data);
  }
  const m = req.url.match(/^\/bot([^/]+)\/(\w+)$/);
  const tok = m && m[1];
  const bot = BOTS[tok];
  if (!bot) return send(404, { ok: false, description: 'Not Found' });
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  const method = m[2];
  state.calls.push(`${bot.username}:${method}`);
  if (bot.dead) return send(401, { ok: false, error_code: 401, description: 'Unauthorized' });
  if (bot.leak) return send(400, { ok: false, error_code: 400, description: `Bad Request: bot ${tok} cannot post here` });
  if (bot.rate429 > 0 && method !== 'deleteMessage') {
    bot.rate429--;
    state.waits.push(Date.now());
    return send(429, { ok: false, error_code: 429, description: 'Too Many Requests: retry after 1', parameters: { retry_after: 1 } });
  }
  let p;
  if (String(req.headers['content-type']).startsWith('multipart/')) {
    const fd = await new Request('http://x', { method: 'POST', headers: { 'content-type': req.headers['content-type'] }, body: raw }).formData();
    p = Object.fromEntries(fd.entries());
  } else p = JSON.parse(raw.toString() || '{}');
  if (method === 'sendDocument') {
    if (p.chat_id !== CHAT) return send(400, { ok: false, description: 'chat not found' });
    const data = Buffer.from(await p.document.arrayBuffer());
    const id = state.nextMsg++;
    const file_id = fileFor(tok, data);
    state.msgs.set(id, { data, file_name: p.document.name, caption: p.caption, parse_mode: p.parse_mode });
    return send(200, { ok: true, result: { message_id: id, document: { file_id, file_unique_id: 'u' + id, file_size: data.length, file_name: p.document.name } } });
  }
  if (method === 'sendMessage') {
    const id = state.nextMsg++;
    state.msgs.set(id, { text: p.text });
    return send(200, { ok: true, result: { message_id: id, text: p.text } });
  }
  if (method === 'forwardMessage') {
    const src = state.msgs.get(Number(p.message_id));
    if (!src || String(p.from_chat_id) !== CHAT) return send(400, { ok: false, description: 'message to forward not found' });
    const id = state.nextMsg++;
    state.msgs.set(id, { ...src, forwarded: true });
    const r = { message_id: id };
    if (src.data) r.document = { file_id: fileFor(tok, src.data), file_size: src.data.length, file_name: src.file_name };
    return send(200, { ok: true, result: r });
  }
  if (method === 'getFile') {
    const f = state.files.get(p.file_id);
    if (!f || f.bot !== tok) return send(400, { ok: false, description: 'Bad Request: wrong file_id or the file is temporarily unavailable' });
    return send(200, { ok: true, result: { file_id: p.file_id, file_path: `documents/${p.file_id}` } });
  }
  if (method === 'deleteMessage') {
    if (!state.msgs.has(Number(p.message_id))) return send(400, { ok: false, description: 'message to delete not found' });
    state.msgs.delete(Number(p.message_id));
    state.deleted.push(Number(p.message_id));
    return send(200, { ok: true, result: true });
  }
  return send(404, { ok: false, description: 'method not found' });
});

const botObj = (tok) => ({ token: tok, username: BOTS[tok].username, channelId: CHAT });

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.TG_API_BASE = `http://127.0.0.1:${server.address().port}`;
  const tg = require('../tg-upload.cjs');
  const logs = [];
  const orig = { log: console.log, error: console.error };
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => logs.push(a.join(' '));
  const results = [];
  const t = async (name, fn) => {
    try { await fn(); results.push(`PASS ${name}`); } catch (e) { results.push(`FAIL ${name}: ${e.stack}`); }
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgup-'));
  const file = path.join(dir, 'tgclients-20261225T000000Z.archive.gz.gpg');
  const data = crypto.randomBytes(tg.PART_BYTES * 2 + 12345);
  fs.writeFileSync(file, data);
  const rec = path.join(dir, 'tgclients-20261225T000000Z.telegram.json');

  await t('usable bot rule matches bots.service isSelectable', () => {
    const u = tg.usableBot;
    assert.equal(u({ lifecycle: 'active_verified', token: 'x', channelId: '1' }), true);
    assert.equal(u({ lifecycle: 'pending_admin', token: 'x', channelId: '1', status: 'active' }), false);
    assert.equal(u({ lifecycle: 'manual_attention', token: 'x', channelId: '1' }), false);
    assert.equal(u({ status: 'active', token: 'x', channelId: '1' }), true); // legacy row, no lifecycle
    assert.equal(u({ status: 'inactive', token: 'x', channelId: '1' }), false);
    assert.equal(u({ lifecycle: 'active_verified', token: 'x' }), false); // no channel
  });

  await t('no usable bot -> NoBotsError (backup.sh maps it to exit 3)', async () => {
    await assert.rejects(tg.upload(file, []), tg.NoBotsError);
  });

  await t('upload: dead bot fails over, 429 retry_after honoured, 3 parts + manifest message', async () => {
    const t0 = Date.now();
    const r = await tg.upload(file, [botObj('T1:dead'), botObj('T2:one')]);
    assert.equal(r.parts.length, 3);
    assert.ok(r.parts.every((p) => p.bot === 'one_bot' && p.bytes <= 19 * 1000 * 1000 && p.message_id && p.file_id));
    assert.equal(r.sha256, crypto.createHash('sha256').update(data).digest('hex'));
    assert.ok(r.manifest_message_id);
    const summary = state.msgs.get(r.manifest_message_id);
    // For people: short and plain, no checksums, ids or JSON.
    assert.match(summary.caption, /^✅ <b>Database backup: \d+ \w{3} \d{4}, \d+:\d\d [AP]M<\/b>/);
    assert.equal(summary.parse_mode, 'HTML');
    assert.ok(!/[0-9a-f]{16}|[{}]|sha256|file_id/.test(summary.caption) && summary.caption.length < 1024);
    r.parts.forEach((p, i) => assert.equal(state.msgs.get(p.message_id).caption, `Part ${i + 1} of ${r.parts.length}`));
    // For the restore tool: the attached JSON alone holds everything the downloader needs.
    const info = JSON.parse(summary.data.toString());
    assert.equal(info.sha256, r.sha256);
    assert.deepEqual(info.parts, r.parts);
    assert.ok(Date.now() - t0 >= 1000, 'waited for retry_after');
    assert.ok(fs.existsSync(rec));
  });

  await t('download with the same bot uses the stored file_id (no forward)', async () => {
    const before = state.calls.length;
    const out = path.join(dir, 'same.gpg');
    await tg.download(rec, out, [botObj('T2:one')]);
    assert.ok(fs.readFileSync(out).equals(data));
    assert.ok(!state.calls.slice(before).some((c) => c.endsWith('forwardMessage')));
  });

  await t('a file_id from one bot is refused for another bot (fake follows Bot API)', async () => {
    const r = JSON.parse(fs.readFileSync(rec, 'utf8'));
    const res = await fetch(`${process.env.TG_API_BASE}/botT3:two/getFile`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ file_id: r.parts[0].file_id }) });
    assert.equal(res.status, 400);
  });

  await t('download with a replacement bot: forward by message_id, fresh file_id, copy deleted', async () => {
    const before = state.calls.length;
    const delBefore = state.deleted.length;
    const out = path.join(dir, 'other.gpg');
    await tg.download(rec, out, [botObj('T1:dead'), botObj('T3:two')]);
    assert.ok(fs.readFileSync(out).equals(data));
    const calls = state.calls.slice(before);
    assert.equal(calls.filter((c) => c === 'two_bot:forwardMessage').length, 3);
    assert.equal(state.deleted.length - delBefore, 3);
    const r = JSON.parse(fs.readFileSync(rec, 'utf8'));
    assert.ok(r.parts.every((p) => state.msgs.has(p.message_id)), 'originals stay');
  });

  await t('corrupt part bytes -> sha mismatch -> next bot used, result still exact', async () => {
    state.corruptOnce = 'T3:two';
    const out = path.join(dir, 'corrupt.gpg');
    await tg.download(rec, out, [botObj('T3:two'), botObj('T2:one')]);
    assert.ok(fs.readFileSync(out).equals(data));
    assert.ok(logs.some((l) => l.includes('sha256 mismatch')));
  });

  await t('always-429 bot: stops after 5 tries, then fails over', async () => {
    const before = state.calls.length;
    const small = path.join(dir, 'tgclients-20261225T010000Z.archive.gz.gpg');
    fs.writeFileSync(small, crypto.randomBytes(1000));
    const r = await tg.upload(small, [botObj('T4:busy'), botObj('T3:two')]);
    assert.equal(state.calls.slice(before).filter((c) => c === 'busy_bot:sendDocument').length, 10); // 5 for the part, 5 for the summary
    assert.equal(r.parts[0].bot, 'two_bot');
  });

  await t('Postgres file: own names, own record next to the Mongo one', async () => {
    const f = path.join(path.dirname(file), 'tgclients-20270101T150552Z.postgres.sql.gz.gpg');
    fs.writeFileSync(f, 'pg bytes');
    const r = await tg.upload(f, [botObj('T3:two')]);
    assert.equal(r.parts[0].name, 'Payments-backup-2027-01-01-part-1-of-1.gpg');
    assert.ok(fs.existsSync(path.join(path.dirname(file), 'tgclients-20270101T150552Z.postgres.telegram.json')));
    assert.match(state.msgs.get(r.manifest_message_id).caption, /Payments and history backup: 1 Jan 2027, 8:35 PM/);
  });
  await t('summary shows the totals of the real manifest format, and leaves the line out without a manifest', async () => {
    const f = path.join(dir, 'tgclients-20261225T224000Z.archive.gz.gpg');
    fs.writeFileSync(f, crypto.randomBytes(1000));
    let r = await tg.upload(f, [botObj('T3:two')]);
    assert.ok(!state.msgs.get(r.manifest_message_id).caption.includes('Saved:'));
    fs.writeFileSync(f.replace('.archive.gz.gpg', '.manifest.json'), JSON.stringify({ total_docs: 612832, collections: { users: 63568, bots: 184 } }));
    r = await tg.upload(f, [botObj('T3:two')]);
    const c = state.msgs.get(r.manifest_message_id).caption;
    assert.ok(c.includes('Database backup: 26 Dec 2026, 4:10 AM') && c.includes('Saved: 612,832 records, 2 collections') && c.includes('in the 1 file above'), c);
  });

  await t('whole-file sha: parts all good but record sha differs -> download rejects, no output file left', async () => {
    const bad = path.join(dir, 'tampered.telegram.json');
    const r = JSON.parse(fs.readFileSync(rec, 'utf8'));
    r.sha256 = crypto.createHash('sha256').update('something else').digest('hex');
    fs.writeFileSync(bad, JSON.stringify(r));
    const out = path.join(dir, 'tampered.gpg');
    await assert.rejects(tg.download(bad, out, [botObj('T2:one')]), /rebuilt file sha256 does not match/);
    assert.ok(!fs.existsSync(out) && !fs.existsSync(out + '.part'));
  });

  await t('log redaction: a real-shaped token inside Telegram error text is masked', async () => {
    const leak = '7012345678:AAHf3kX9-q_ZrT8LmN2pQwErTyUiOpAsDfG';
    const before = logs.length;
    const f = path.join(dir, 'tgclients-20261225T020000Z.archive.gz.gpg');
    fs.writeFileSync(f, crypto.randomBytes(1000));
    await tg.upload(f, [botObj(leak), botObj('T3:two')]);
    const mine = logs.slice(before).join('\n');
    assert.ok(mine.includes('cannot post here'), 'the error was logged');
    assert.ok(!mine.includes(leak) && !mine.includes('AAHf3kX9'), 'token leaked into the log');
  });

  await t('every bot fails -> upload rejects (CLI exit 1; backup.sh alerts, keeps VM1+VM3 copies)', async () => {
    await assert.rejects(tg.upload(file, [botObj('T1:dead')]), /failed with every bot/);
  });

  await t('no token in any log line', () => {
    const all = logs.join('\n');
    for (const tok of Object.keys(BOTS)) assert.ok(!all.includes(tok), `token ${tok.slice(0, 2)} leaked`);
  });

  console.log = orig.log; console.error = orig.error;
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  for (const r of results) console.log(r);
  const failed = results.filter((r) => r.startsWith('FAIL')).length;
  console.log(`${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
main();
