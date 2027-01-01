'use strict';
// Unit tests for bk.cjs pure parts. Run: node test/bk.test.cjs
const a = require('assert');
process.env.UMS_API_KEY = 'test-key';
const { dumpUri, liveCounts, parseDumpLog, compareCounts, sendAlert, fetchConfig, pgService } = require('../bk.cjs');
let n = 0;
const queue = [];
const t = (name, fn) => queue.push([name, fn]);
// fake fetch: answers[host] = list of [status, body]; last entry repeats
function fakeFetch(answers, calls) {
  return async (url) => {
    const host = new URL(url).hostname;
    calls.push(host);
    const list = answers[host] || [[503, 'down']];
    const [status, body] = list.length > 1 ? list.shift() : list[0];
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };
}
t('dumpUri replaces readPreference=primary (the cause of the 0.08 MiB/s dump)', () => {
  a.equal(dumpUri('mongodb://u:p@h1,h2/?ssl=true&readPreference=primary&replicaSet=x'), 'mongodb://u:p@h1,h2/?ssl=true&readPreference=secondaryPreferred&replicaSet=x');
  a.equal(dumpUri('mongodb://u:p@h1/?readPreference=primary'), 'mongodb://u:p@h1/?readPreference=secondaryPreferred');
});
t('dumpUri adds it when missing', () => {
  a.equal(dumpUri('mongodb+srv://u:p@c.x.net/db'), 'mongodb+srv://u:p@c.x.net/db?readPreference=secondaryPreferred');
  a.equal(dumpUri('mongodb://u:p@h/?ssl=true'), 'mongodb://u:p@h/?ssl=true&readPreference=secondaryPreferred');
});
t('parseDumpLog reads backquoted names (mongodump 100.20 format)', () => {
  const log = '2026-12-25T07:22:41.033+0000\tdone dumping `tgclients.visionShadow` (22495 documents)\n2026-12-25T07:27:44.942+0000\tdone dumping `tgclients.web_push_config` (1 document)\n';
  a.deepEqual(parseDumpLog(log), { visionShadow: 22495, web_push_config: 1 });
});
t('parseDumpLog also reads plain names', () => {
  a.deepEqual(parseDumpLog('x\tdone dumping tgclients.users (1000 documents)\n'), { users: 1000 });
});
t('liveCounts uses exact counts, not replica metadata (stats2 was 222 low, 2026-12-31)', async () => {
  const db = {
    listCollections: () => ({ toArray: async () => [{ name: 'stats2' }, { name: 'system.views' }] }),
    collection: () => ({ estimatedDocumentCount: async () => 243, countDocuments: async () => 465 }),
  };
  a.deepEqual(await liveCounts(db), { stats2: 465 });
  a.equal(compareCounts({ stats2: 465 }, await liveCounts(db)).ok, true);
});
t('compareCounts tolerance max(50, 1%)', () => {
  a.equal(compareCounts({ users: 1000, bots: 1 }, { users: 1040, bots: 1 }).ok, true);
  a.equal(compareCounts({ users: 1000, bots: 1 }, { users: 1100, bots: 1 }).ok, false);
  a.equal(compareCounts({ users: 200000 }, { users: 201500 }).ok, true);
  a.equal(compareCounts({ users: 200000 }, { users: 202500 }).ok, false);
});
t('compareCounts fails on a live collection missing from the dump, or no collections', () => {
  a.equal(compareCounts({ users: 1 }, { users: 1, newColl: 5 }).ok, false);
  a.equal(compareCounts({}, {}).ok, false);
});
t('alert: 2xx with body false on both hosts is NOT delivered (3 tries each, then reject)', async () => {
  const calls = []; global.fetch = fakeFetch({ 'cms.paidgirls.site': [[201, 'false']], 'ums.paidgirls.site': [[201, 'false']] }, calls);
  await a.rejects(sendAlert('x', { backoffMs: 1 }), /not delivered/);
  a.deepEqual(calls, ['cms.paidgirls.site', 'cms.paidgirls.site', 'cms.paidgirls.site', 'ums.paidgirls.site', 'ums.paidgirls.site', 'ums.paidgirls.site']);
});
t('alert: cms first; a 502 then body true counts as delivered via cms', async () => {
  const calls = []; global.fetch = fakeFetch({ 'cms.paidgirls.site': [[502, 'bad gateway'], [201, 'true']] }, calls);
  a.equal((await sendAlert('x', { backoffMs: 1 })).host, 'cms.paidgirls.site');
  a.deepEqual(calls, ['cms.paidgirls.site', 'cms.paidgirls.site']);
});
t('alert: cms keeps answering false, ums true -> delivered via ums', async () => {
  const calls = []; global.fetch = fakeFetch({ 'cms.paidgirls.site': [[201, 'false']], 'ums.paidgirls.site': [[201, 'true']] }, calls);
  a.equal((await sendAlert('x', { backoffMs: 1 })).host, 'ums.paidgirls.site');
});
t('config: ums down -> falls back to cms', async () => {
  const calls = []; global.fetch = fakeFetch({ 'ums.paidgirls.site': [[502, 'x']], 'cms.paidgirls.site': [[200, { mongodburi: 'mongodb+srv://u:p@c.x.net/' }]] }, calls);
  a.match((await fetchConfig()).uri, /^mongodb\+srv:.*c\.x\.net\/$/);
  a.deepEqual(calls, ['ums.paidgirls.site', 'cms.paidgirls.site']);
});
t('config: a localhost URI is refused on every host, and the URI is not in the error', async () => {
  const calls = []; global.fetch = fakeFetch({ 'ums.paidgirls.site': [[200, { mongodburi: 'mongodb://u:secretpw@localhost:27017/x' }]], 'cms.paidgirls.site': [[200, { mongodburi: 'mongodb://u:secretpw@127.0.0.1:27017/x' }]] }, calls);
  await a.rejects(fetchConfig(), (e) => /localhost/.test(e.message) && !/secretpw/.test(e.message));
});
t('pgService decodes the password and asks for TLS; a missing URL throws', () => {
  const u = new URL('postgresql://db.x.co:5432/postgres?sslmode=disable');
  u.username = 'me';
  u.password = 'p@ss#'; // URL stores it percent-encoded
  a.ok(u.href.includes('p%40ss%23'));
  a.equal(pgService(u.href), '[backup]\nhost=db.x.co\nport=5432\ndbname=postgres\nuser=me\npassword=p@ss#\nsslmode=require\n');
  a.throws(() => pgService(undefined));
});
(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); n++; console.log('PASS', name); } catch (e) { console.log('FAIL', name, e.message.split('\n')[0]); }
  }
  console.log(`${n}/${queue.length} passed`);
  process.exit(n === queue.length ? 0 : 1);
})();
