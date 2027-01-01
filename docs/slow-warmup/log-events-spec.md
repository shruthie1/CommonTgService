# Account event log lines (spec, 2027-01-01)

Goal: one line per account event, same format on both pools, easy to grep.
Log-only change. No new DB writes, Telegram calls, flags or behaviour changes.
Evidence rung: live VM log counts (read-only SSH, nice 19) plus static code reading. Built locally 2027-01-01 (not committed, not deployed): unit tests only, no live line seen yet.
Raw census output: `/private/tmp/claude-503/-Users-SaiKumar-Shetty-Documents-Projects-local/3bba52dc-8942-43ed-acf5-a3c3d63cd1c3/scratchpad/logcensus/` (`vm*-census.txt`, `vm*-counts.txt`).

## 1. What the logs hold today (day 2026-12-31 UTC, out + error file)

| Process | Lines/day | Bytes/day | Pool |
|---|---|---|---|
| cms (VM2) | 71,104 | 7.2 MB | buffer |
| ums (VM1) | 100,745 | 10.9 MB | promote |
| ums-test (VM1) | 4,545 | 0.5 MB | none (raw users only) |

Top patterns. N = noise for account work.

| Process | Pattern | Lines/day | Noise |
|---|---|---|---|
| cms | JSON continuation lines (multi-line objects, no level) | 39,064 | N |
| cms | AuthGuard `Request Received` + HTTP `GET /folders...` (dp*.jpg) | 19,694 | N |
| cms | warm-up debug `Client ••••N warmup: storedPhase=...` + 6 JSON lines | 1,410 x 7 | N, replace |
| cms | `Reusing healthy client` | 904 | N |
| cms | per channel: `joining @` / `trying to join` / `Joined channel Success` | 785 / 766 / 716 | N after join line |
| cms | `Creating new client {` (5 lines) + gramJS banner + `Connected Client Succesfully` + `Client Disconnected` | 442 x 8 | replace |
| cms | `warmup-health kind=join_delegated_one` (debug) | 628 | N |
| cms | OrganicActivity `Performing light organic activity` | 379 | N |
| cms | `upi-accounts` / `upi-revenue` / `upi-labels` (every 5 min) | 288 each | N |
| cms | ScheduledJobs `Starting` / `Completed scheduled job` | 273 each | N |
| ums | AuthGuard + HTTP `/webTelemetry` | 25,338 | N |
| ums | JSON continuation lines | 20,912 | N |
| ums | AuthGuard + HTTP `/upi-ids`, `/timestamps/stalled`, `/clients/maskedcls/*`, `/web-chat/state`, `/monitor/fleet` | ~22,000 | N |
| ums | per channel `joining @` / `trying to join` / `Joined` | 2,092 / 848 / 574 | N after join line |
| ums | `Skipping unsafe active channel N` | 1,244 | N |
| ums | connect block (same as cms) | 791 x 8 | replace |
| ums | `[channel-supply] kind=skip reason=harsh|limited` | 685 / 457 | N |
| ums-test | JSON continuation + gramJS stacks (AUTH_KEY_UNREGISTERED x115) | 2,770 | N |
| ums-test | connect block, `retire-guard kind=users_session_only`, `client-channel engage` | 230 / 110 / 141 | raw users |

Other facts: cms restarted 2 to 6 times a day (Dec 25 to 31, `Nest application successfully started`). Distinct masked endings per day: cms 312 to 638, ums 788 to 891.

## 2. Wanted events: logged today or not

Paths: BCS = `src/components/shared/base-client.service.ts`, CM = `src/components/Telegram/utils/connection-manager.ts`.

| Event | Logged today at | Missing |
|---|---|---|
| connect | CM:212 `Creating new client` (5 lines), `client-operations.ts:43` `Connected Client Succesfully`, CM:304 `Client creation failed` + stack | reason, pool, acct, result on one line, error code token. Live lines say `autoDisconnect: true`, so many connects are not pool callers and nobody can tell which |
| warm-up step | BCS:3751 debug before the step (no result); BCS:1332 run totals only; BCS:3884 free-text error; BCS:3433 `warmup-step kind=set2fa` (2FA fails only) | per-step result, error code, age in days, attempt number, acct. A retried step overwrites `failedUpdateAttempts`, so no history |
| backup login | BCS:4560 `createDistinctSessionString` logs only a duplicate (BCS:4588); `users-session kind=...` at BCS:2947-2970, 4617-4636, 5221-5285, 5474-5523, `users.service.ts:970` | one created/failed line with path (backup, rotate, heal); pool and acct (most `users-session` lines have no `pool=`) |
| join turn | BCS:4149 per channel (debug); BCS:4331 `[channel-supply] kind=joined` (supply turns only); BCS:4342 `join-sweep kind=round` totals | per-turn joined/failed/why for every turn. Round totals are lost when cms restarts mid-round |
| account lost | BCS:1054 `X client ••••N status updated to inactive`; CM:349 `Marking user as expired`; reason only in the DB row (BCS:1061) and the Telegram notice | reason code, last good connect, last step, age, acct |

## 3. Line format

```
acct-event kind=<connect|step|backup|join|lost> at=<ISO UTC, seconds> pool=<buffer|promote|-> acct=<pool _id, 24 hex|-> m=••••1234 result=<token> reason=<token|-> [kind fields]
```

Rules:
- Field order is fixed. Values have no spaces: `[A-Za-z0-9_.:-]`. Unknown = `-`.
- `acct` is the pool doc `_id`. It is unique where the last 4 digits collide. `m` stays for people.
- `at` is needed because the pm2 prefix has no date.
- `reason` is a Telegram error code (`SESSION_REVOKED`, `FLOOD_WAIT`) or a short code (`health`, `warmup`, `join`).

| kind | result values | kind fields |
|---|---|---|
| connect | `ok`, `failed` | `why=<health|warmup|join|leave|backup|rotate|api|other>` |
| step | `ok`, `noop`, `failed` | `step=<action> phase=<phase> ageDays=<n> try=<failedUpdateAttempts+1>` |
| backup | `created`, `failed`, `duplicate` | `path=<backup_session|rotate_session|heal_backup> tries=<n>` |
| join | `ok`, `partial`, `failed`, `none` | `joined=<n> requested=<n> failed=<n> left=<n> supply=<true|false>` |
| lost | `inactive` | `lastConnect=<ISO|-> lastStep=<phase|-> lastStepAt=<ISO|-> ageDays=<n>` |

`_id` at each site: step and lost read it from the doc they already hold. Join, backup and connect read it from the map below.
Map, no new reads: `src/components/shared/acct-event.ts` holds the formatter and one bounded `Map<mobile, {pool, _id}>` (5,000 entries, oldest dropped). Filled where docs are already read: `queueForTurn(doc)`, the warm-up loop, `runHealthCheck` poolDoc. Cleared only on a `lost` line (not in `removeFromJoinMap`: the join line prints after it). A miss prints `pool=- acct=-`. ConnectionManager reads pool and acct there, so call sites pass only `why`.
Other values: `step` reason is the first error code `handleError` saw while the Telegram step ran (the step's own catch or `runWarmupStep`'s catch both call it). A Telegram step that returns 0 updates is `failed`; `organic_only` and unknown actions are `noop`; a parked-busy rotation is `noop reason=parked_busy`. `ageDays` counts from `enrolledAt`. Reason codes: Telegram or our own upper-case code (`FLOOD_WAIT_300` prints `FLOOD_WAIT`), `TIMEOUT`, the error class name, else `error`. Never error text. Any digit run of 7+ in a value prints `#`.

## 4. Where to emit (fewest places)

| Event | Emit at | Change |
|---|---|---|
| connect | CM `createNewClient` wraps the build (`buildNewClient`): one line on return, one on throw (every throw: refused pool key, user not found, lease lost, Telegram error) | Done. Removed the `Creating new client` line and `client-operations.ts` `Connected Client Succesfully`. Optional `why` on `GetClientOptions`; 13 pool call sites pass it (warmup, join, leave, health). Others print `why=other`. The `Client creation failed` error line and its stack stay. A reused client prints nothing |
| step | `processClient` is a short wrapper: it resolves `now` and the action once, calls `runWarmupStep` (the old body, unchanged but for one line marking a Telegram step in `stepErrorCodes`), then logs | Done. `ProcessClientResult` is unchanged. A throw clears the mark and propagates with no line. `advance_to_ready` prints `ok` only after its DB write returned. `wait`, `join_channels` and early skips print nothing. The JSON payload of the `warmup: storedPhase=` debug line is dropped (the line stays) |
| backup | `createDistinctSessionString`, one line per call: `created` on return, `duplicate` when every attempt was rejected, `failed` on throw | Done. The `Rejected duplicate/empty rotated session` warn stays |
| join | First statement of each turn's `finally` | Done. `failed` = turn error with 0 joins, `partial` = joins then an error, `ok` = joins or a join request, `none` = nothing. A dead channel sets `reason` but not `failed` (same as `join-sweep` totals). `[channel-supply] kind=joined` and `join-sweep kind=round` unchanged |
| lost | `updateStatus`, only when status is `inactive`, the doc was found and its before-status was not `inactive` | Done. Reason = `classifyRoleEventReason(message)`. `lastConnect` = max(lastConnectedAt, lastChecked, organicActivityAt). `lastStep`/`lastStepAt` = warmupPhase / lastUpdateAttempt of the AFTER doc |

Code and tests that read these lines (must stay green or change together):
- `__tests__/channel-supply-sweep.spec.ts:315,328` (`joining @`), `:394` (`kind=joined`)
- `__tests__/warmup-join-throughput.spec.ts:129-288` (`warmup-health kind=run`), `:570,663` (`join-sweep kind=round`)
- `__tests__/end-to-end-warmup.spec.ts:979` (`warmup-step kind=set2fa`)
- `__tests__/base-client-role-events.spec.ts:154` (`role-event kind=skip`)
- `users/__tests__/users.service.spec.ts:599-635`, `__tests__/join-turn-reconnect.spec.ts:198`, `base-client.coverage.spec.ts:1483,3054` (`users-session`)
- No skill or script greps these lines (checked tg-soak, tg-cms-restart, all skills, `local/docs`, tg-platform scripts).

Each new line needs a red/green test: the line text for one case per kind.
Tests: `src/components/shared/__tests__/acct-event.spec.ts` (formatter, step, backup, join, lost) and `src/components/Telegram/utils/__tests__/connection-manager-acct-event.spec.ts` (connect). Each kind has ok and failure cases, a throwing-logger case and a no-full-mobile check. `emitAcctEvent` is synchronous and swallows every error.

## 5. Expected lines a day (from Dec 25 to 31 counts)

| kind | cms | ums | ums-test |
|---|---|---|---|
| connect | 330-480 | 670-790 | ~230 (`pool=-`) |
| step | 5-20 | 15-35 | 0 |
| backup | 5-30 | 0-10 | 0 |
| join | 150-280 | 220-450 | 0 |
| lost | 0-8 | 0-4 | 0 |
| Total added | ~500-800 | ~900-1,300 | ~230 |
| Removed (warm-up JSON, connect block) | ~13,000 | ~8,000 | ~1,600 |

Net: fewer lines on every process. Added size about 100-150 KB a day.

## 6. ums vs ums-test, retention, disk

- No double count. ums-test registers only `UMS_TEST_SCHEDULER` jobs (`scheduled-jobs.service.ts:291`): raw-user maintenance, which excludes pool mobiles. Dec 31: ums-test had 0 warm-up or join lines and 2 promote lines; ums had 5,954. ums-test connects print `pool=-`, so filter on `pool=promote`.
- VM1: pm2-logrotate max 10 MB, retain 7, daily at 00:00 UTC. ums-out is 10.5-12.5 MB a day, so it rotates twice a day and keeps only about 3.5 days (oldest now 2026-12-28 18:28). Error files and ums-test keep 7 days. No archive on VM1.
- VM2: same rotate settings; `/root/cms-log-archive.sh` (cron 00:20 UTC) keeps cms gz files 90 days. Now 14 files, 3.0 MB.
- Disk: VM1 96 GB, 29 GB used, 68 GB free, `.pm2/logs` 771 MB. VM2 96 GB, 16 GB used, 81 GB free, `.pm2/logs` 739 MB. `pm2-log-trim.sh` (200 MB cap) trimmed nothing.
- Open owner decision: copy the cms archive script for ums on VM1. Without it, promote history stays about 3.5 days.

## 7. Reading the lines

```bash
L='/root/.pm2/logs/cms-out.log'          # ums: /root/.pm2/logs/ums-out.log
# Every event of one account
grep -h 'acct-event' $L | grep 'acct=6650c1f0a1b2c3d4e5f60718'
# Old days on VM2
zcat /root/log-archive/cms/cms-out__2027-01-0*.gz | grep 'acct-event kind=lost'
# Connect results by reason
grep -o 'acct-event kind=connect .*' $L | awk '{for(i=1;i<=NF;i++){split($i,a,"=");f[a[1]]=a[2]} print f["why"], f["result"], f["reason"]}' | sort | uniq -c | sort -rn
# Failed warm-up steps with age and try
grep 'acct-event kind=step' $L | grep 'result=failed' | awk '{for(i=1;i<=NF;i++){split($i,a,"=");f[a[1]]=a[2]} print f["step"], f["reason"], f["ageDays"], f["try"]}' | sort | uniq -c
# Joins per account today (works across restarts)
grep 'acct-event kind=join' $L | awk '{for(i=1;i<=NF;i++){split($i,a,"=");f[a[1]]=a[2]} j[f["acct"]]+=f["joined"]} END{for(k in j) print j[k], k}' | sort -rn | head
# Lost accounts: reason, last good connect, last step
grep 'acct-event kind=lost' $L | awk '{for(i=1;i<=NF;i++){split($i,a,"=");f[a[1]]=a[2]} print f["at"], f["pool"], f["acct"], f["reason"], f["lastConnect"], f["lastStep"]}'
```
