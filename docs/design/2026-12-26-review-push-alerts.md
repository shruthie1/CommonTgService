# Review push alerts (design, 2026-12-26)

Status 2026-12-26: build step 2 is built in CMS, local only, not deployed. Code: `src/components/review-alerts/`, job
`cms-review-alerts` (every minute, CMS scheduler). **O**
and tests, but production never runs them. No env flag or route turns Credit on; it needs a code change.

Not built: manual Credit, learning and the widget count (step 4), the ops-channel alert
when every phone fails (only logged as `review-alert kind=all_failed`), user activity in the rank.

The phone gets a push when a screenshot needs a person. Two alerts: **block it?** (on) and **credit it?** (off).
Expected load: about 9 a day with both lanes (63 in the last 7 days, measured on 2,328 live screenshots); Block alone
about 1 a day (6 chats in 7 days).

## What gets sent

|             | Block it? (on)                                                                                                                    | Credit it? (off)                                                                                                                                                     |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Meaning     | Bot credited, has a real fake sign                                                                                                | Looks paid to us, bot did not credit                                                                                                                                 |
| Rule        | `check` view entry in group `fake` (chance reaches the line, `payment-proofs.fake-chance.ts`), not stamped, muted or marked | Payee ours, payment finished, ₹20 to under ₹1,000, no fake sign, not a reused receipt or image, UTR not credited elsewhere, chat not marked fake or `canReply` 0 |
| Amount      | Unreviewed credited ₹ of the chat                                                                                                | Screenshot amount (highest of the day)                                                                                                                               |
| Wait        | None                                                                                                                              | ₹300 and over: 3 min. Under ₹300: 10 min                                                                                                                           |
| Age         | Newest unreviewed credited screenshot under 1 hour old                                                                            | Screenshot under 1 hour old                                                                                                                                          |
| Last 7 days | 6 chats                                                                                                                           | 57 alerts, ₹13,395 asked (28 were ₹300 and over)                                                                                                                   |

- The 1-hour age limit means the first run never sends a backlog.
- Credit: ₹300+ with details asked (`NO_UTR_VELOCITY`, `DETAILS_PAGE_AWAITED`) is included, even with no details sent.
- Credit: the wait drops chats that fix themselves: 53 of 216 such screenshots were credited within 10 min.
- Not sent, stays in the tabs: high value only (51 chats), repeats, failed payments, not paid to us, already reviewed.

## How it stays smart

1. One alert per chat, lane and IST day. A later screenshot sends a new push only if the amount is higher.
2. Rank: ₹ amount, then the newest screenshot. More than 3 single pushes in 10 min: the rest go as one "N to review".
3. Planned (step 4), not built: answers move each fake sign's chance; the line falls from 50% at ₹100 to 30% at ₹500.
4. The payment check's own marks never count: it made 26 of the 34 marks from the same signs.
5. Planned (step 4), not built: after 20 answers for a Credit reason code, 95% one way stops its push; 1 in 10 still goes.

## Flow

1. tg-aut saves the verdict in `paymentProofs` (no change).
2. The job runs only in the process with `CMS_SCHEDULER` on. A lease row (`controlPlaneJobRuns` `_id: 'review-alerts'`,
   3 min) lets one run at a time even if another process also has the flag.
3. Each minute: one read for any subscription (none: stop). Then the newest `paymentProofs.createdAt` and the retry rows.
   Nothing new and no retry: stop. Otherwise run the rules over the cached 15-day review window (60 s cache, secondary).
4. Claim `reviewAlerts` row `_id = chatId:lane:day` atomically (unique `_id`), then send. Two processes cannot both claim.
5. Send to every phone at once, high urgency, TTL 1 hour, one 15 s timeout. A 404, 410 or invalid subscription is
   deleted. Other failures count `consecutiveFailures` and the phone stays.
6. Retry: a send that failed on every phone retries each minute, at most 5 times, within 1 hour. A claim left by a
   dead process retries after 5 min. A failed alert whose screenshot no longer qualifies becomes `dropped`.
7. Text: title "Block it? ₹350", body "₹350 credited · ramya1 · EDITED_PICTURE". Credit (off): "₹350 not credited ·
   ramya1 · No UTR". No user name, no image, no chat id in title or body. The tap URL and notification tag carry the
   chat id; they are inside the encrypted payload and not shown.
8. Tap opens the chat in Pulse. No action from the notification itself: the operator must see the screenshot first.

**VAPID keys:** env `VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY`, else the shared `web_push_config` doc (created once if
missing). If neither loads, the job logs `review-alert kind=no_vapid` and sends nothing.

**Why Pulse, not the widget app:** the widget's alarm does not wake a sleeping phone. Instant push there needs Firebase
and a new APK. The CMS already has a web push sender. The widget can later show "3 to review".

**Subscriptions:** `GET /review-alerts/key`, `POST /review-alerts/subscribe | unsubscribe | test`, API key or
allowlisted IP (global AuthGuard; not an origin-only path). `/push/*` accepts a forgeable website origin and feeds
customer reminders, so it is not used.

## Data and load

- New collections: `operatorPushSubscriptions` (unique `endpoint`), `reviewAlerts` (TTL 60 days on `createdAt`, index
  `state + createdAt`). Created by autoIndex on each process boot. `paymentProofs` indexes unchanged (autoIndex off).
- Size: one row per phone, about 1 to 9 alert rows a day.
- Per minute, with a phone and nothing new: 5 small indexed operations (subscription, lease claim, newest screenshot, retry rows, lease release). A new screenshot adds one 15-day window
  read, shared with the review page cache.

## Actions

- **Block:** exists (`POST /fake-payment/:chatId/mark`). Sets `canReply` 0 and removes the revenue.
- **Credit:** does not exist. New CMS route calls a new route on the client's tg-aut, which runs its normal credit claim.
  Refused when: already credited, same UTR credited, chat marked fake, `canReply` 0, ₹1,000 or more, over 24 h old.
  Records who credited it and when. Ships only after the under-18 stop is live, with the Credit lane.

## Build order

1. CMS job in log-only mode for a day: compare its picks with the tabs.
2. Push, "Turn on alerts" button in Pulse, tap-through, Block lane. Undo: turn alerts off in Pulse, or `git revert`.
3. Learning from answers, widget count.

## Known gaps (review 2026-12-26)

- Logs `kind=sent` and `kind=all_failed` print `key`, which holds the full chat id. Mask to the last 4.
- `consecutiveFailures` is counted but never prunes a phone that keeps failing.
- Block alerts read a 60 s cache on a secondary: a chat handled less than a minute ago can still alert.

## Checks

- Tests: `TG_IT_MONGO=0 npx jest src/components/review-alerts src/components/web-push`: 4 suites, 70 tests pass.
  Covered: rule limits, Credit lane held in production, double send, two processes, dead process claim, dead phone.
- Real phone (OnePlus, ColorOS): screen off for 1 hour, alert must arrive within 2 min of being due.
- Alert to the ops channel when a push fails on every phone (not built).
