# FakeTelegramServer: behaviour spec (stage 0, design section 9.2)

One implementation per repo: CMS `src/__regression__/support/fake-telegram.ts`, tg-platform
`tests/regression/support/fake-telegram.mjs`. Both follow this file. Each repo has a spec test that checks its
fake against the numbered rules below.

## Identity

1. A key is identified by `keyId` = sha256 hex of the 256-byte auth key decoded from the StringSession
   (`keyid-vectors.json`). A session string that does not decode gets `raw:` + sha256 of the trimmed string.
2. A key belongs to one account (mobile). The server knows each key as `live` or `dead` (with a reason).
   An account is `live`, `deactivated` or `banned`.

## Sockets and the duplicate rule

3. `connect()` opens one socket for the client's key. A dead key fails the connect with its reason
   (default `AUTH_KEY_UNREGISTERED`).
4. Two open sockets on one keyId at the same time: the key becomes dead with `AUTH_KEY_DUPLICATED`, both
   sockets fail, every later RPC on that key throws `AUTH_KEY_DUPLICATED`, and the server records a violation.
   Every scenario checks "no violation" after each step.
5. A socket is closed by `destroy()`, `disconnect()`, or `_sender.disconnect()`. `_destroyed` is a client
   flag only: the server's socket table is the truth (a test can make `destroy()` resolve while the socket
   stays open).

## Scripts (per key or per account)

6. Per-RPC errors: any error text (any classifier code, `FLOOD_WAIT_n`, `TIMEOUT`), a hang (never settles
   until released), or a delay. A script can fire once or every time.
7. `connect()` can hang, fail, or resolve after `destroy()`. GramJS `connect()` ignores destroy, so a
   connect released after `destroy()` still opens its socket (late connect).
8. `destroy()` can throw, hang, or resolve while leaving the socket open. Same for `_sender.disconnect()`.
9. A connection-state drop closes the socket without `destroy()`; the client reports `connected = false` and
   `_destroyed = false`. `reconnect()` opens a new socket under rule 4.

## Messages

10. Per (account, chatId): a message list with increasing ids, `readInboxMaxId`, `readOutboxMaxId`.
    `deliver()` appends an inbound message and fires the `NewMessage` handlers of every client with an open
    socket on that account. With no open socket the message stays in history only (unread).
11. `getMessages(chat, { limit, minId, ids })`, `getDialogs()` with `unreadCount`, read marks through
    `markAsRead` / `sendReadAcknowledge` / `messages.ReadHistory`, and `sendMessage` (outbound, raises
    `readInboxMaxId` like the official client does when it replies).
12. The server keeps an event log (connect, close, rpc, violation) with a step counter for assertions.

## Login (new key)

13. `auth.SendCode` (client `start()` with an empty session): the account must exist and be `live` (banned:
    `PHONE_NUMBER_BANNED`, deactivated: `USER_DEACTIVATED`). The code arrives as an inbound message in chat
    `777000` of the account, text `Login code:** <code>. ...`, so a client already connected reads it.
14. `auth.SignIn` with the right code mints a NEW key for the account (never an existing key), opens one socket
    for it under rule 4, and `session.save()` returns its session string. A wrong code fails
    `PHONE_CODE_INVALID`; an account with a 2FA password and another password fails `PASSWORD_HASH_INVALID`.
    Both RPCs take per-mobile scripts (rule 6).
