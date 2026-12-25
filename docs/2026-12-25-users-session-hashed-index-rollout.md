# users.session: unique `session_1` to hashed `session_hashed` (rollout)

Goal: free about 62 MiB of the Mongo free plan quota ("512 MB"). The schema now declares `{ session: 'hashed' }` (not unique). `create()` and `PATCH /user/:tgId` look up the session first, so a session another doc holds is still rejected (409). All other writers store only fresh Telegram keys.

Space: while both indexes exist, the new hashed index adds only a few MiB (one 64-bit hash per doc), not another 62 MiB.

Every step that writes to Mongo needs the owner's go. Do not run anything below from the laptop against a localhost Mongo.

## 0. Pre-check (read-only)

Hashed indexes reject arrays. The build fails if any doc stores `session` as an array:

```js
db.users.countDocuments({ session: { $type: "array" } })   // must be 0; else stop and ask the owner
```

## 1. Deploy

1. Ship CommonTgService (skill tg-ship). Message peer sessions first.
2. Restart `cms` on VM2, then `ums-test` and `ums` on VM1 (skill tg-cms-restart). All three run the same bundle and all three run autoIndex.
3. Check that the downloaded `cts-master.js` on each VM contains `hashed` (the users schema is its only use: `grep -c hashed`). Check that `pm2 jlist` uptime of each process is later than the push.

## 2. Confirm the new index (read-only)

```js
db.users.getIndexes().map(i => [i.name, JSON.stringify(i.key), !!i.unique])
// expect session_1 {"session":1} true  AND  session_hashed {"session":"hashed"} false
db.users.stats().indexSizes            // session_hashed size, session_1 about 62 MiB
db.users.find({ session: "x" }).hint("session_hashed").explain().queryPlanner.winningPlan
// expect IXSCAN on session_hashed (the planner may still pick session_1 while both exist)
```

Mongoose swallows a failed autoIndex build and does NOT log it. The only proof is `getIndexes()` plus the explain above. If `session_hashed` is missing, do not go on.

## 3. Confirm no old build runs

An old bundle still has `unique: true`. On every start its autoIndex recreates `session_1` (about 62 MiB) if it was dropped. Before the drop:

- `cms`, `ums`, `ums-test` all show the new bundle (step 1.3).
- No other process loads the users schema. tg-platform only reads `users` and creates no index on it (checked 2026-12-25).

## 4. Drop `session_1` (owner's OK)

```js
db.users.dropIndex("session_1")
db.users.find({ session: "x" }).explain().queryPlanner.winningPlan   // now session_hashed, no hint
db.stats()                                                            // dataSize + indexSize about 62 MiB lower
```

After the next natural CMS restart, run `getIndexes()` again: `session_1` must not come back.

## 5. Rollback

Code: `git revert` the change and redeploy cms, ums-test and ums.

- `session_1` not dropped yet: nothing else to do. Optionally drop `session_hashed` with the owner's OK.
- `session_1` already dropped: the old build's autoIndex rebuilds the unique index on start. Before the redeploy:
  1. Free space: the rebuild needs about 62 MiB under the 512 MiB quota. Check `db.stats()` data + index size.
  2. Duplicates: the unique build fails if two docs now share a session. Check read-only:
     ```js
     db.users.aggregate([{ $group: { _id: "$session", n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }, { $count: "dupSessions" }])
     ```
     Any result above 0: stop and ask the owner. Never delete users docs to make the index build.
  3. A failed autoIndex build is swallowed by Mongoose and not logged: CMS keeps running without `session_1`. Confirm with `getIndexes()` and `db.users.find({ session: "x" }).explain().queryPlanner.winningPlan`.

## Who can still write a duplicate session

- `create()` (signup, `POST /user`): blocked by the lookup. Two concurrent inserts of the same session string can both pass the lookup. Signup keys are fresh, so the same string never arrives twice.
- `PATCH /user/:tgId` (`update`) with a `session` field: refused with 409 when another doc holds it (lookup). Its own current session still works. Same race as `create()`, operator only.
- `updateByFilter`: no caller sets `session`.
- `backfillFromPool` and `replaceSessionOfRow`: write only keys created just before. A collision is not possible.

A duplicate holds the same key as its twin. Expiry by session (`expireSessionRow`, signup revoke) expires both. Connections are per mobile, so a duplicate adds no second connect.
