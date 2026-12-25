# Old-main self hide (2026-12-25)

Owner decision 2026-12-25. After a swap the old main hides its privacy through its own tg-aut process, which is still connected on it. CMS creates no new login and does not use the pool key for this.

## Why

Live logs 19 to 25 Dec: 110 swaps, 7 hides failed, never retried. 6 of the 7 failed with AUTH_KEY_UNREGISTERED on the users backup (`users.session`).

## Flow (CMS, `client.service.ts` `updateClientSession`)

1. Cutover commit, then `prepareNewMainForLive`.
2. Only when `formalities=true`: `oldMainHidItself` sends one `POST <clients.repl>/privacy/hide` with body `{"mobile":"<old mobile>"}`. It uses `fetchWithTimeout` (the usual `x-api-key`), a 45 s timeout and no retry. The mobile goes in the body only. Logs mask it.
3. deployKey restart. It always runs.
4. `handleReplacedClient`. Today's users-session privacy step (`handleFormalities`) runs unless tg-aut answered `{"hidden":true}`.

Only the route's JSON `{"hidden":true}` skips today's users-session step. Every other answer runs `handleFormalities` unchanged: `hidden:false` (502, 409), 404, an nginx HTML or empty 5xx, an unrelated 2xx, a timeout, a refused connection, or no `repl`. After a failed hide there may be no parked episode, and `handleFormalities` also catches a banned or frozen old main.

`fetchWithTimeout` is called with `validateStatus: () => true` and 0 retries, so every status comes back with its body: no bypass, no retry, no throw. A timeout or refused connection returns undefined and still sends `fetchWithTimeout`'s own two bot notices (the attempt failure, then "retries exhausted").

Older tg-aut processes run for a long time, so CMS works with both builds. The path is decided on every swap and never cached per client, because a client can restart onto a new build at any time. The users-session path stays in the code.

## Cost before the restart

At most 45 s more before deployKey, plus the time of fetchWithTimeout's own notices after a timeout.

- Swap lease: TTL 10 min, renewed every 2 min while the run lasts (`degraded-swap.ts:96`, `:102`). Not affected.
- Swap-maintenance claim: 1 h (`scheduled-jobs.service.ts:35`). Not affected.
- tg-aut's `/setupClient` call: 30 s per attempt, +5 s per retry, up to 3 retries; retries join the in-flight run (`client.service.ts:134`, `setupInFlightMap` at `:965`). A swap already runs past 30 s (probes up to 45 s, parked wait up to 20 s). The extra wait can use up more of tg-aut's retries before it gets the answer. The restart that follows replaces that process anyway.
- The old main keeps serving users for those seconds. The new main stays idle until the restart.

## Rollback

`git revert` of the commit, then redeploy CMS.
