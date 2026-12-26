#!/usr/bin/env node
/**
 * Restore rows from a userData retention archive (src/components/user-data/user-data.retention.ts).
 *
 * Where the files are: on the UMS host (VM1, process `ums`), ~/tg-archives/userdata-retention/ of the process user
 * (/root/tg-archives/userdata-retention/). A nightly run writes one file per part of at most 1,000 rows,
 * `userData-<UTC time>-<pid>-p<N>.ejson.gz` (runs before 2026-12-27 wrote one file without `-p<N>`). Each file's log line
 * `userdata-retention kind=archive_open file=<name> sha256=<16 hex>` names it with its checksum; the summary line gives
 * the first file and `files=<count>`. Restore a run by running this script once per part file (each run reads one
 * file). A row already present (same _id) is skipped, so a row archived by two runs is inserted once. Files are never
 * deleted by code.
 *
 * Format: gzip of one canonical EJSON document per line (BSON types kept: Int32 / Double / Long / ObjectId / Date).
 *
 * The driver is found from the CURRENT DIRECTORY first (then this file's folder): `mongodb`, else `mongoose`'s copy.
 * On VM1 the repo is not checked out; the bundle's node_modules are in /root/helpers (server repo branch `ums`, which
 * has mongoose). Copy this one file there and run it from /root/helpers:
 *
 *   scp scripts/restore-userdata-archive.cjs root@<VM1>:/root/tg-archives/restore-userdata-archive.cjs
 *   ssh root@<VM1>
 *   cd /root/helpers
 *   export MONGO_URI='<tgclients URI, from UMS GET /configuration; never echo it>'
 *   node /root/tg-archives/restore-userdata-archive.cjs /root/tg-archives/userdata-retention/<file>            # dry run
 *   node /root/tg-archives/restore-userdata-archive.cjs /root/tg-archives/userdata-retention/<file> --chat <id> # one person
 *   node /root/tg-archives/restore-userdata-archive.cjs /root/tg-archives/userdata-retention/<file> --apply    # write
 *
 * Steps:
 *   1. Check the printed sha256 prefix against the file's archive_open log line.
 *   2. Dry run: rows to insert, rows already present (same _id), rows skipped because the person came back and a newer
 *      row exists for the same chatId + profile (unique index chatId_Profile). A skipped row is never merged or
 *      overwritten. Running it again after an apply inserts nothing.
 *   3. Get the owner's go for the write, then --apply. Each row is inserted as archived (same _id, same types) with
 *      insertOne; nothing else changes.
 *
 * The URI comes from the env only and is never printed; a localhost URI is refused. Output prints counts only (the
 * archive holds personal data).
 */
const fs = require('fs');
const crypto = require('crypto');
const zlib = require('zlib');

/** `mongodb` (or mongoose's bundled driver), resolved from the current directory first, then this file's folder. */
function loadDriver() {
  const paths = [process.cwd(), __dirname];
  try {
    return require(require.resolve('mongodb', { paths }));
  } catch {
    return require(require.resolve('mongoose', { paths })).mongo;
  }
}

function readArchive(file, driver = loadDriver()) {
  const { EJSON } = driver.BSON;
  const raw = zlib.gunzipSync(fs.readFileSync(file));
  const docs = raw.toString('utf8').split('\n').filter((l) => l.length > 0).map((l) => EJSON.parse(l, { relaxed: false }));
  return { docs, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}

/**
 * Plan and (with apply) insert the archived rows into `col` (the userData collection). Returns counts only.
 * A row whose _id exists, or whose chatId + profile already has a row, is skipped.
 */
async function restoreRows(col, docs, { apply = false } = {}) {
  let present = 0;
  let cameBack = 0;
  const toInsert = [];
  for (const d of docs) {
    if (await col.findOne({ _id: d._id }, { projection: { _id: 1 } })) { present++; continue; }
    if (await col.findOne({ chatId: d.chatId, profile: d.profile }, { projection: { _id: 1 } })) { cameBack++; continue; }
    toInsert.push(d);
  }
  let inserted = 0;
  let failed = 0;
  if (apply) {
    for (const d of toInsert) {
      try {
        await col.insertOne(d);
        inserted++;
      } catch (e) {
        failed++;
        console.error(`insert failed: ${e.code ?? ''} ${String(e.message).replace(/\d{6,}/g, (r) => `****${r.slice(-4)}`)}`);
      }
    }
  }
  return { toInsert: toInsert.length, present, cameBack, inserted, failed };
}

function parseArgs(argv) {
  const apply = argv.includes('--apply');
  const chatAt = argv.indexOf('--chat');
  const chat = chatAt >= 0 ? argv[chatAt + 1] : null;
  const file = argv.find((a, i) => !a.startsWith('--') && (chatAt < 0 || i !== chatAt + 1));
  return { apply, chat, file };
}

function checkUri(uri) {
  if (!uri) throw new Error('set MONGO_URI in the env');
  if (/localhost|127\.0\.0\.1/.test(uri)) throw new Error('refusing a localhost Mongo URI');
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const { apply, chat, file } = parseArgs(argv);
  if (!file) throw new Error('give the archive file');
  const driver = loadDriver();
  const { docs: all, sha256 } = readArchive(file, driver);
  const docs = chat ? all.filter((d) => d.chatId === chat) : all;
  console.log(`archive rows=${all.length} sha256=${sha256.slice(0, 16)} selected=${docs.length}`);
  checkUri(env.MONGO_URI);
  const client = new driver.MongoClient(env.MONGO_URI);
  await client.connect();
  try {
    const r = await restoreRows(client.db('tgclients').collection('userData'), docs, { apply });
    console.log(`to_insert=${r.toInsert} already_present=${r.present} skipped_came_back=${r.cameBack}`);
    console.log(apply ? `inserted=${r.inserted} failed=${r.failed}` : 'dry run: nothing written (add --apply)');
  } finally {
    await client.close();
  }
}

module.exports = { loadDriver, readArchive, restoreRows, parseArgs, checkUri };

if (require.main === module) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
