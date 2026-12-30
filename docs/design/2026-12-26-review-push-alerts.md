# Review push alerts (design, 2026-12-26)

Status 2026-12-26: build step 2 is built in CMS, local only, not deployed. Code: `src/components/review-alerts/`, job
`cms-review-alerts` (every minute, CMS scheduler). **O**
and tests, but production never runs them. No env flag or route turns Credit on; it needs a code change.

Not built: manual Credit, learning and the widget count (step 4), the ops-channel alert
when every phone fails (only logged as `review-alert kind=all_failed`), user activity in the rank.

The phone gets a push when a screenshot needs a person: **block it?** (on), **credit it?** (off), **paid** (on) and
**check this payment** (on).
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

## Check this payment (on, 2026-12-30)

A refused screenshot that may be genuine gets one push so the owner can check the bank. Code: `pickRefusedAlerts`,
`refusedWhy` in `review-alerts.rules.ts`; lane `refused`, `_id = chatId:refused:day`.

| Reason (body text)            | When                                                                                       |
| ----------------------------- | ------------------------------------------------------------------------------------------ |
| Blocked by bot                | The payment check blocked the chat over this screenshot (`ask.kind` fraud + `ask.blockedAt`) |
| Payee unreadable              | Verdict outcome `other` with reason `PAYEE_UNKNOWN` (tg-aut, coming)                        |

- Both: ₹20 to under ₹1,000, arrived under 1 hour ago, not credited, not reviewed, not a repeat or reused receipt (same
  image in another chat, same UTR credited anywhere), and no credit in the chat after it.
- Never: hard proof (`DISCLAIMER_*`, `SECOND_FAKE`, `LAXMI_PAYEE`, `PERSONA_PAYEE`, `UPI_NOT_OURS`, `FAKE_TEXT`,
  `EDITED_PICTURE`, `AI_WATERMARK`, `BLOCKLIST_*`, `UTR_REUSED*`), a failed or pending payment, outcomes `repeat`,
  `cross_client`, `not_ours`, `not_receipt`, `over_limit`, a chat an operator marked fake. The payment check's own mark
  (`system:proof-gate`) and its `canReply` 0 do not stop it.
- Wait as Credit (3 min at ₹300+, else 10 min). Same one-per-chat-and-day rule; folded into "N to review" like Block.
- Text: "Check this payment ₹50", body "₹50 refused · ramya1 · Blocked by bot". Tap: `/review?tab=all&result=not_credited&chat=<id>`.
- Measured 2026-12-30, real rules replayed minute by minute over 2,448 live screenshots (12-23 to 12-30): 10 pushes in
  7 days, all Blocked by bot (12-24: 2, 12-25: 1, 12-26: 1, 12-27: 4, 12-28: 1, 12-29: 1). Payee unreadable is not
  written yet; the rows it will relabel (`not_ours`, payee unknown, `NOT_PAID_TO_US`) add about 7 in 7 days. About 2
  to 3 a day in all. 61 bot blocks with hard proof were held back.
- Known gap: a block lands on the screenshot row about 15 min after it arrived. The job looks again only on a new
  screenshot fleet-wide (one every few minutes), so the push can come a few minutes after the block.

## How it stays smart

0. **Paid** (owner 2026-12-30): every credited payment of ₹200 or more, one push per payment (`_id = proofId:paid`), never
   folded into "N to review" (36 in 7 days, about 5 a day).
1. Block and Credit: one alert per chat, lane and IST day. A later screenshot sends a new push only if the amount is higher.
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
  Records who credited it.

## Build order

1. CMS job in log-only mode for a day: compare its picks with the tabs.
2. Push, "Turn on alerts" button in Pulse, tap-through, Block lane. Undo: turn alerts off in Pulse, or `git revert`.
3. Learning from answers, widget count.

## Known gaps (review 2026-12-26)

- Logs `kind=sent` and `kind=all_failed` print `key`, which holds the full chat id. Mask to the last 4.
- `consecutiveFailures` is counted but never prunes a phone that keeps failing.
- Block alerts read a 60 s cache on a secondary: a chat handled less than a minute ago can still alert.

## Checks

- Tests: `TG_IT_MONGO=0 npx jest src/components/review-alerts src/components/payment-proofs --maxWorkers=3`: 13
  suites, 343 tests pass (2026-12-30). Covered: rule limits, Credit lane held in production, double send, two
  processes, dead process claim, dead phone, Check this payment (each reason and each never-case).
- Real phone (OnePlus, ColorOS): screen off for 1 hour, alert must arrive within 2 min of being due.
- Alert to the ops channel when a push fails on every phone (not built).
