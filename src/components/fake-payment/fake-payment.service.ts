import { BadRequestException, ConflictException, HttpException, HttpStatus, Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { UserData, UserDataDocument } from '../user-data/schemas/user-data.schema';
import { AnalyticsPgError, AnalyticsPgReader } from '../daily-analytics/analytics-pg.reader';
import { ChannelCategory } from '../bots/channel-category.enum';
import { getBotsServiceInstance } from '../../utils';
import { maskDigitRuns } from '../../utils/redact-secrets';
import { PaymentProofsService } from '../payment-proofs/payment-proofs.service';
import { moneyCredited, parseProofId, proofIdOf, proofLedgerChatId } from '../payment-proofs/payment-proofs.classify';
import { PAYMENT_PROOF_COLLECTION } from '../payment-proofs/schemas/payment-proof.schema';
import { amountOf } from '../payment-uncredit/uncredit.plan';
import { FakePaymentHistoryEntry } from '../payment-proofs/payment-proofs.views';
import { isWebChatFake, isWebChatId, WEB_CHAT_ID_RE, WEB_CHAT_USERS } from './web-fake';
import { clientsForProfiles, defaultTelegramGet, TelegramClientRef, TelegramGet, TelegramUnblock, unblockOnClients } from './telegram-unblock';

const CLIENTS_COLLECTION = 'clients';

/**
 * Operator fake-payment mark (owner decision 2026-11-02; tg-platform docs/design/2026-11-02-fake-payment-flag.md).
 *
 * If ANY payment of a chatId (any persona, any client) is marked fake, NONE of that user's payments count as revenue,
 * the user is blocked and owed nothing. The mark is chat level and lives on existing records (no new table/collection):
 *   - Mongo userData (source of truth for tg-aut): fakePaymentAt / fakePaymentBy / fakePaymentReason on EVERY row of
 *     the chatId, the row's payAmount / canReply saved in fakePaymentPrev (so the unmark can restore them), then
 *     payAmount 0 and canReply 0. tg-aut (payments/fake-payer.ts) credits nothing and places no call while any row
 *     carries fakePaymentAt.
 *   - Postgres (revenue): payment_event.is_fake on the chat's rows, via fake_payment_mark(chat) /
 *     fake_payment_unmark(chat) from tg-platform/analytics/upgrade-2026-11-02-fake-payment.sql. The
 *     payment_event_owner view zeroes owner_amount for every payment of a chat with any is_fake row; the functions
 *     also take the chat's payers out of (and back into) daily_client/daily_mobile.
 *
 * userData.cheatCount (the complaint score) is never read or written here.
 *
 * Audit (redesign 2026-11-07): the mark also stores fakePaymentProofIds (the proofs the operator judged) and every
 * mark / unmark / unmute appends to fakePaymentHistory, which the unmark keeps. Both are declared in the UserData
 * schema (2026-11-20) and stripped from the generic userData routes (user-data.owned-keys.ts): only this service writes them.
 * "Not fake" (notFake) undoes an operator mark (unmark) or a payment-check fraud block / unknown mute (canReply 1,
 * limitTime 0 on the muted rows, open fraud asks closed in paymentProofs).
 *
 * Order: Mongo first (it stops tg-aut at once), then Postgres. Both halves are idempotent, so a failure in the second
 * is reported (HTTP 502 with what was done) and the operator simply repeats the same action.
 *
 * Why CMS owns this write (not tg-aut): tg-aut's only Postgres path is the append-only, batched, spooled analytics
 * sink (no synchronous transactional UPDATE that can report failure to the operator) and tg-aut runs per client;
 * CMS is one process that already holds both the userData model and the analytics Postgres pool.
 */
export const CHAT_ID_RE = /^-?\d{3,20}$/;
export { WEB_CHAT_ID_RE };
const MAX_REASON = 300;
const MAX_BY = 60;
/** Who acted when the caller sends no name (tg-chats has no operator login; app-wide key). */
export const DEFAULT_BY = 'tg-chats';
/**
 * The marker tg-aut's proof gate sends (tg-platform apps/tg-aut/src/payments/fake-payer.ts AUTO_FAKE_MARK_BY). tg-aut
 * treats a chat whose every marked row carries it as system-marked: a real payment may lift it. So it never replaces
 * an operator's marker (re-mark), and an unmark by it never removes an operator's mark (409).
 */
export const SYSTEM_MARK_BY = 'system:proof-gate';
const MAX_PROOF_IDS = 50;

export interface FakePaymentPgMark {
    /** payment rows flagged by THIS call (0 on a repeat). */
    marked_now: number;
    payments: number;
    amount_marked: number;
    payer_days: number;
    payer_days_skipped: number;
}

export interface FakePaymentPgUnmark {
    unmarked_now: number;
    amount_restored: number;
    payer_days: number;
}

type Row = Pick<UserData, 'chatId' | 'profile' | 'clientId' | 'payAmount' | 'highestPayAmount' | 'canReply' | 'cheatCount' | 'fakePaymentAt' | 'fakePaymentBy' | 'fakePaymentReason' | 'fakePaymentPrev'>
    & { _id: unknown; fakePaymentProofIds?: string[]; fakePaymentHistory?: FakePaymentHistoryEntry[] };

const ROW_PROJECTION = {
    chatId: 1, profile: 1, clientId: 1, payAmount: 1, highestPayAmount: 1, canReply: 1, cheatCount: 1, fakePaymentAt: 1,
    fakePaymentBy: 1, fakePaymentReason: 1, fakePaymentPrev: 1, fakePaymentProofIds: 1, fakePaymentHistory: 1,
};

/**
 * Web fake of a visitor linked to a Telegram chat (identity contract 2026-12-29): tg-aut books the visitor's new web
 * payments under the Telegram chat id. A chat-wide fake_payment_mark on that id would zero the Telegram user's whole
 * revenue (payment_event_owner) for a stranger's forwarded link, so the web mark voids only the web proofs' own rows
 * (payment_void by proof id, this reason prefix) and the unmark unvoids only rows carrying the prefix.
 */
export const WEB_FAKE_VOID_PREFIX = 'web fake';

export interface LinkedWebVoids { proofs: number; voided: number; already: number; noRow: number; ambiguous: number; fakeMarked: number }
export interface LinkedWebUnvoids { proofs: number; unvoided: number; notVoided: number; keptOtherVoid: number; fakeMarked: number }

type LinkedWebProof = { proofId?: string; chatId: string; clientId: string; profile: string; telegramMsgId: number; amount?: number; creditAmount?: number; servedAt?: Date; verdict?: { outcome?: string }; ledgerChatId?: string };

function clean(value: unknown, max: number): string {
    return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function pgMessage(err: AnalyticsPgError | undefined): string {
    if (!err) return 'unknown error';
    return err.code ? `${err.message} (${err.code})` : err.message;
}

@Injectable()
export class FakePaymentService {
    private readonly logger = new Logger(FakePaymentService.name);

    constructor(
        @InjectModel(UserData.name) private readonly userDataModel: Model<UserDataDocument>,
        private readonly pg: AnalyticsPgReader,
        /** Payments review list cache: patched after every userData write so the list shows the mark at once. */
        @Optional() private readonly paymentProofs?: PaymentProofsService,
    ) {}

    /** Mongo write, then the review-list cache patch (also after a partial bulkWrite failure). */
    private async writeRows(chatId: string, ops: unknown[]): Promise<void> {
        if (!ops.length) return;
        try {
            await this.userDataModel.bulkWrite(ops as any, { ordered: true });
        } finally {
            await this.paymentProofs?.chatChanged(chatId);
        }
    }

    /** Log form of a chat id: last 4 digits only (owner rule: every log line masks ids). */
    private static masked(chatId: string): string {
        return `****${chatId.slice(-4)}`;
    }

    private chatIdOrThrow(chatId: unknown): string {
        const id = typeof chatId === 'number' && Number.isSafeInteger(chatId)
            ? String(chatId)
            : typeof chatId === 'string'
                ? chatId.trim()
                : '';
        if (!CHAT_ID_RE.test(id) && !WEB_CHAT_ID_RE.test(id)) {
            throw new BadRequestException('chatId must be a numeric Telegram chat id or web_<id>');
        }
        return id;
    }

    private isWebChatId(chatId: string): boolean {
        return isWebChatId(chatId);
    }

    /**
     * Credited web proofs of this web chat whose payment_event row is booked under another chat id (linked visitor).
     * Proofs an Uncredit journal holds are left to Uncredit / Recredit.
     */
    private async linkedWebProofs(webChatId: string): Promise<LinkedWebProof[]> {
        if (typeof this.userDataModel.db?.collection !== 'function') return [];
        const rows = await this.userDataModel.db.collection(PAYMENT_PROOF_COLLECTION).find(
            { chatId: webChatId, ledgerChatId: { $exists: true, $nin: [null, '', webChatId] }, uncredited: { $exists: false } },
            { projection: { proofId: 1, chatId: 1, clientId: 1, profile: 1, telegramMsgId: 1, amount: 1, creditAmount: 1, servedAt: 1, verdict: 1, ledgerChatId: 1 } },
        ).toArray() as unknown as LinkedWebProof[];
        return rows.filter((p) => moneyCredited(p) && !!p.servedAt && amountOf(p.creditAmount ?? p.amount) > 0
            && proofLedgerChatId(p) !== webChatId);
    }

    private linkedWebFailed(action: 'mark' | 'unmark', chatId: string, by: string, reason: string, error: string | undefined): never {
        this.logger.error(`fake-payment ${action} ${FakePaymentService.masked(chatId)}: linked web proofs, Postgres failed: ${maskDigitRuns(error)}`);
        this.notify('error', `Fake payment ${action}: Postgres FAILED on linked web payments (repeat the ${action})`, chatId, by, reason, [
            { label: 'Postgres error', value: String(error) },
        ]);
        throw new HttpException(
            { message: `Mongo and chat-level Postgres done; linked web payments failed. Repeat the ${action}.`, chatId, postgresError: error },
            HttpStatus.BAD_GATEWAY,
        );
    }

    /** Web mark, linked visitor: void each credited web proof's own payment_event row (never the Telegram chat's mark). */
    private async voidLinkedWebProofs(chatId: string, by: string, reason: string): Promise<LinkedWebVoids> {
        const out: LinkedWebVoids = { proofs: 0, voided: 0, already: 0, noRow: 0, ambiguous: 0, fakeMarked: 0 };
        for (const p of await this.linkedWebProofs(chatId)) {
            out.proofs++;
            const pg = await this.pgCall<{ status: string }>(
                'SELECT status FROM payment_void($1, $2, $3, $4, $5::integer, $6::timestamptz, $7, $8)',
                [proofIdOf(p), proofLedgerChatId(p), p.clientId, p.profile, amountOf(p.creditAmount ?? p.amount),
                    new Date(p.servedAt as Date).toISOString(), `${WEB_FAKE_VOID_PREFIX}: ${reason}`.slice(0, 300), by],
            );
            if (!pg.row) this.linkedWebFailed('mark', chatId, by, reason, pg.error);
            const st = pg.row.status;
            if (st === 'voided') out.voided++;
            else if (st === 'already') out.already++;
            else if (st === 'ambiguous') out.ambiguous++;
            else if (st === 'fake_marked') out.fakeMarked++;
            else out.noRow++;
        }
        return out;
    }

    /** Web unmark, linked visitor: unvoid only the rows the web mark voided (void_reason prefix); other voids stay. */
    private async unvoidLinkedWebProofs(chatId: string, by: string, reason: string): Promise<LinkedWebUnvoids> {
        const out: LinkedWebUnvoids = { proofs: 0, unvoided: 0, notVoided: 0, keptOtherVoid: 0, fakeMarked: 0 };
        for (const p of await this.linkedWebProofs(chatId)) {
            out.proofs++;
            const proofId = proofIdOf(p);
            const ledger = proofLedgerChatId(p);
            let failure: AnalyticsPgError | undefined;
            const found = await this.pg.query<{ void_reason: string | null }>(
                `SELECT void_reason FROM payment_event
                  WHERE chat_id = $1 AND void_proof_id = $2 AND voided_at IS NOT NULL ORDER BY id LIMIT 1`,
                [ledger, proofId],
                (e) => { failure = e; },
            );
            if (!found) this.linkedWebFailed('unmark', chatId, by, reason, pgMessage(failure));
            if (!found.length) { out.notVoided++; continue; }
            if (!String(found[0].void_reason ?? '').startsWith(`${WEB_FAKE_VOID_PREFIX}:`)) { out.keptOtherVoid++; continue; }
            const pg = await this.pgCall<{ status: string }>('SELECT status FROM payment_unvoid($1, $2)', [proofId, ledger]);
            if (!pg.row) this.linkedWebFailed('unmark', chatId, by, reason, pg.error);
            if (pg.row.status === 'unvoided') out.unvoided++;
            else if (pg.row.status === 'fake_marked') out.fakeMarked++;
            else out.notVoided++;
        }
        return out;
    }

    private async rows(chatId: string): Promise<Row[]> {
        return this.userDataModel.find({ chatId }, ROW_PROJECTION).lean<Row[]>().exec();
    }

    /**
     * One greppable line per mark (owner 2026-11-19: the mark is chat-wide, across every client, persona and account
     * mobile): what it covered in both stores. Read-only and fire-and-forget: mark() starts it after the response
     * path (both writes done, notice sent), so the shared 2-connection pool and its 10 s timeout never delay the
     * response. A failed or rejected read is logged as "pg coverage unavailable", never thrown.
     */
    private logMarkCoverage(chatId: string, rows: Row[], postgres: { payerDays: number; payerDaysSkipped: number }): void {
        const mongoClients = new Set(rows.map((r) => r.clientId).filter(Boolean)).size;
        const line = (pg: string) =>
            this.logger.warn(`[fake-mark] chat ${FakePaymentService.masked(chatId)} mongo rows ${rows.length} clients ${mongoClients} | ${pg} | payer-days ${postgres.payerDays} skipped ${postgres.payerDaysSkipped}`);
        void this.readMarkCoverage(chatId)
            .then(line)
            .catch((e: unknown) => line(`pg coverage unavailable (${maskDigitRuns((e as Error)?.message ?? e)})`));
    }

    private async readMarkCoverage(chatId: string): Promise<string> {
        const cov = await this.pgCall<{ rows: number; fake: number; clients: number; personas: number; mobiles: number }>(
            `SELECT count(*)::int AS rows, count(*) FILTER (WHERE is_fake)::int AS fake, count(DISTINCT client_id)::int AS clients,
                    count(DISTINCT persona_id)::int AS personas, count(DISTINCT mobile)::int AS mobiles
               FROM payment_event WHERE chat_id = $1`,
            [chatId],
        );
        return cov.row
            ? `pg rows ${Number(cov.row.rows)} fake ${Number(cov.row.fake)} clients ${Number(cov.row.clients)} personas ${Number(cov.row.personas)} mobiles ${Number(cov.row.mobiles)}`
            : `pg coverage unavailable (${maskDigitRuns(cov.error)})`;
    }

    private async pgCall<T>(sql: string, params: unknown[]): Promise<{ row?: T; error?: string }> {
        let failure: AnalyticsPgError | undefined;
        const rows = await this.pg.query<T>(sql, params, (e) => { failure = e; });
        if (!rows) return { error: pgMessage(failure) };
        return { row: rows[0] };
    }

    /** Postgres half of the mark (Telegram and web chats). Failure: error log, alert, HTTP 502 with what Mongo did. */
    private async pgMarkOrThrow(chatId: string, by: string, reason: string, mongo: { rows: number; newlyMarked: number }) {
        const pg = await this.pgCall<FakePaymentPgMark>('SELECT * FROM fake_payment_mark($1)', [chatId]);
        if (!pg.row) {
            this.logger.error(`fake-payment mark ${FakePaymentService.masked(chatId)}: Mongo marked ${mongo.newlyMarked}/${mongo.rows} rows, Postgres failed: ${maskDigitRuns(pg.error)}`);
            this.notify('error', 'Fake payment mark: Postgres FAILED (repeat the mark)', chatId, by, reason, [
                { label: 'Mongo rows marked', value: `${mongo.newlyMarked}/${mongo.rows}` },
                { label: 'Postgres error', value: String(pg.error) },
            ]);
            throw new HttpException(
                { message: 'Mongo marked; Postgres failed, revenue not yet excluded. Repeat the mark.', chatId, mongo, postgresError: pg.error },
                HttpStatus.BAD_GATEWAY,
            );
        }
        return {
            markedNow: Number(pg.row.marked_now),
            payments: Number(pg.row.payments),
            amountMarked: Number(pg.row.amount_marked),
            payerDays: Number(pg.row.payer_days),
            payerDaysSkipped: Number(pg.row.payer_days_skipped),
        };
    }

    /** Postgres half of the unmark (Telegram and web chats). Failure: error log, alert, HTTP 502 with what Mongo did. */
    private async pgUnmarkOrThrow(chatId: string, by: string, reason: string, mongo: { rowsUnmarked: number }) {
        const pg = await this.pgCall<FakePaymentPgUnmark>('SELECT * FROM fake_payment_unmark($1)', [chatId]);
        if (!pg.row) {
            this.logger.error(`fake-payment unmark ${FakePaymentService.masked(chatId)}: Mongo unmarked ${mongo.rowsUnmarked} rows, Postgres failed: ${maskDigitRuns(pg.error)}`);
            this.notify('error', 'Fake payment unmark: Postgres FAILED (repeat the unmark)', chatId, by, reason, [
                { label: 'Mongo rows unmarked', value: String(mongo.rowsUnmarked) },
                { label: 'Postgres error', value: String(pg.error) },
            ]);
            throw new HttpException(
                { message: 'Mongo unmarked; Postgres failed, revenue still excluded. Repeat the unmark.', chatId, mongo, postgresError: pg.error },
                HttpStatus.BAD_GATEWAY,
            );
        }
        return {
            unmarkedNow: Number(pg.row.unmarked_now),
            amountRestored: Number(pg.row.amount_restored),
            payerDays: Number(pg.row.payer_days),
        };
    }

    /** Current mark state in both stores (read-only). Postgres trouble is reported in `postgres.error`, never thrown. */
    async status(rawChatId: string) {
        const chatId = this.chatIdOrThrow(rawChatId);
        if (this.isWebChatId(chatId)) {
            const webDocs = typeof this.userDataModel.db?.collection === 'function'
                ? await this.userDataModel.db.collection(WEB_CHAT_USERS).find({ webChatId: chatId }).toArray()
                : [];
            const markedRows = webDocs.filter((d) => isWebChatFake(d));
            return {
                chatId,
                marked: markedRows.length > 0,
                mongo: {
                    rows: webDocs.length,
                    markedRows: markedRows.length,
                    personas: webDocs.map((d) => ({
                        profile: String(d.clientId ?? 'web'),
                        clientId: d.clientId ? String(d.clientId) : null,
                        payAmount: Number(d.totalPaid) || 0,
                        canReply: d.blocked ? 0 : 1,
                        cheatCount: Number(d.fakeAttempts) || 0,
                        fakePaymentAt: d.blocked ? (d.blockedAt ?? d.updatedAt ?? null) : null,
                        fakePaymentBy: d.blocked && d.blockedBy ? String(d.blockedBy) : null,
                        fakePaymentReason: d.blocked && d.blockedReason ? String(d.blockedReason) : null,
                    })),
                },
                postgres: { error: null, payments: null },
            };
        }
        const rows = await this.rows(chatId);
        const pay = await this.pgCall<{ payments: number; amount: number; fake_payments: number; owner_amount: number }>(
            `SELECT count(*)::int AS payments, coalesce(sum(o.amount), 0)::bigint AS amount,
                    count(*) FILTER (WHERE p.is_fake)::int AS fake_payments,
                    coalesce(sum(o.owner_amount), 0)::bigint AS owner_amount
               FROM payment_event_owner o JOIN payment_event p ON p.id = o.id
              WHERE o.chat_id = $1`,
            [chatId],
        );
        const markedRows = rows.filter((r) => r.fakePaymentAt != null);
        const fakePayments = pay.row ? Number(pay.row.fake_payments) : 0;
        return {
            chatId,
            marked: markedRows.length > 0 || fakePayments > 0,
            mongo: {
                rows: rows.length,
                markedRows: markedRows.length,
                personas: rows.map((r) => ({
                    profile: r.profile,
                    clientId: r.clientId ?? null,
                    payAmount: r.payAmount,
                    canReply: r.canReply,
                    cheatCount: r.cheatCount,
                    fakePaymentAt: r.fakePaymentAt ?? null,
                    fakePaymentBy: r.fakePaymentBy ?? null,
                    fakePaymentReason: r.fakePaymentReason ?? null,
                })),
            },
            postgres: {
                error: pay.error ?? null,
                payments: pay.row
                    ? {
                        payments: Number(pay.row.payments),
                        amount: Number(pay.row.amount),
                        fakePayments,
                        ownerAmount: Number(pay.row.owner_amount),
                    }
                    : null,
            },
        };
    }

    /** Optional proof ids the operator judged: must be proof ids of this chat. */
    private proofIdsOrThrow(chatId: string, raw: unknown): string[] {
        if (raw === undefined || raw === null) return [];
        if (!Array.isArray(raw) || raw.length > MAX_PROOF_IDS || raw.some((p) => parseProofId(p)?.chatId !== chatId)) {
            throw new BadRequestException(`proofIds must be at most ${MAX_PROOF_IDS} proof ids of this chat`);
        }
        return [...new Set(raw.map((p) => String(p).trim()))];
    }

    /** Mark every row of the chat fake (Mongo), then Postgres. Idempotent. */
    async mark(rawChatId: string, body: { by?: unknown; reason?: unknown; proofIds?: unknown } = {}) {
        const chatId = this.chatIdOrThrow(rawChatId);
        const by = clean(body.by, MAX_BY) || DEFAULT_BY;
        const reason = clean(body.reason, MAX_REASON);
        if (!reason) throw new BadRequestException('reason is required');
        const proofIds = this.proofIdsOrThrow(chatId, body.proofIds);

        if (this.isWebChatId(chatId)) {
            const now = new Date();
            let matched = 0;
            let newlyMarked = 0;
            if (typeof this.userDataModel.db?.collection === 'function') {
                const col = this.userDataModel.db.collection(WEB_CHAT_USERS);
                const existing = await col.find({ webChatId: chatId }, { projection: { _id: 1, blocked: 1 } }).toArray();
                matched = existing.length;
                newlyMarked = existing.filter((d) => d.blocked !== true).length;
                // The proof gate never replaces an operator's block (blockedBy): it only blocks rows not yet blocked.
                await col.updateMany(
                    by === SYSTEM_MARK_BY
                        ? { webChatId: chatId, $or: [{ blocked: { $ne: true } }, { blockedBy: SYSTEM_MARK_BY }] }
                        : { webChatId: chatId },
                    {
                        $set: {
                            blocked: true,
                            blockedBy: by,
                            blockedReason: reason,
                            blockedAt: now,
                            lastSeenAt: now,
                        },
                        $push: {
                            auditLog: {
                                $each: [{ action: 'block', at: now, operator: by, reason }],
                                $slice: -20,
                            },
                        },
                    } as any,
                );
            }
            await this.paymentProofs?.chatChanged(chatId);
            const mongo = { rows: matched, newlyMarked };
            // Same Postgres mark as a Telegram chat on the rows booked under web_<id> (old rows, unlinked visitors).
            // Rows of a linked visitor sit under the Telegram chat id: only those proofs' rows are voided, never the
            // Telegram chat's own mark or its other payments (identity contract 2026-12-29). Telegram userData untouched.
            const chatMark = await this.pgMarkOrThrow(chatId, by, reason, mongo);
            const postgres = { ...chatMark, linkedWeb: await this.voidLinkedWebProofs(chatId, by, reason) };
            this.logger.warn(`fake-payment mark ${FakePaymentService.masked(chatId)} by ${by}: web ${newlyMarked}/${matched}, pg ${JSON.stringify(postgres)}`);
            return { chatId, marked: true, mongo, postgres };
        }

        const rows = await this.rows(chatId);
        const now = new Date();
        const takesOver = (r: Row): boolean => r.fakePaymentBy !== by && by !== SYSTEM_MARK_BY;
        const ops = rows.map((r) => r.fakePaymentAt == null
            ? {
                updateOne: {
                    filter: { _id: r._id, fakePaymentAt: null },
                    update: {
                        $set: {
                            fakePaymentAt: now,
                            fakePaymentBy: by,
                            fakePaymentReason: reason,
                            fakePaymentPrev: { payAmount: r.payAmount ?? 0, canReply: r.canReply ?? 1 },
                            ...(proofIds.length ? { fakePaymentProofIds: proofIds } : {}),
                            payAmount: 0,
                            canReply: 0,
                        },
                        $push: { fakePaymentHistory: { action: 'mark', by, reason, at: now, proofIds } },
                    },
                },
            }
            // Already marked (a re-mark, e.g. after someone set canReply back by hand): block again, keep the
            // original fakePaymentPrev / fakePaymentAt so the unmark still restores the pre-mark values.
            // A different marker takes the mark over (fakePaymentBy / reason, a 'mark' history entry): an operator
            // confirming a proof-gate mark makes it an operator mark, which tg-aut never lifts. The proof gate never
            // takes over another marker's mark.
            : {
                updateOne: {
                    filter: { _id: r._id },
                    update: takesOver(r)
                        ? {
                            $set: {
                                fakePaymentBy: by,
                                fakePaymentReason: reason,
                                ...(proofIds.length ? { fakePaymentProofIds: proofIds } : {}),
                                payAmount: 0,
                                canReply: 0,
                            },
                            $push: { fakePaymentHistory: { action: 'mark', by, reason, at: now, proofIds } },
                        }
                        : { $set: { payAmount: 0, canReply: 0 } },
                },
            });
        const newlyMarked = rows.filter((r) => r.fakePaymentAt == null).length;
        await this.writeRows(chatId, ops);
        const mongo = { rows: rows.length, newlyMarked };

        const postgres = await this.pgMarkOrThrow(chatId, by, reason, mongo);
        this.logger.warn(`fake-payment mark ${FakePaymentService.masked(chatId)} by ${by}: mongo ${newlyMarked}/${rows.length}, pg ${JSON.stringify(postgres)}`);
        this.notify('warning', 'Payment marked fake', chatId, by, reason, [
            { label: 'Persona rows', value: `${newlyMarked} newly marked of ${rows.length}` },
            { label: 'Payments excluded', value: postgres.payments ? `${postgres.payments} (₹${postgres.amountMarked} newly)` : 'none in Postgres (no payment_event rows for this chat)' },
            { label: 'Payer-days taken back', value: `${postgres.payerDays} (skipped ${postgres.payerDaysSkipped})` },
        ]);
        this.logMarkCoverage(chatId, rows, postgres);
        return { chatId, marked: true, mongo, postgres };
    }

    /** Remove the mark: restore each row's untouched payAmount / canReply from fakePaymentPrev, then Postgres. Idempotent. */
    async unmark(rawChatId: string, body: { by?: unknown; reason?: unknown } = {}) {
        const chatId = this.chatIdOrThrow(rawChatId);
        const by = clean(body.by, MAX_BY) || DEFAULT_BY;
        const reason = clean(body.reason, MAX_REASON);
        const now = new Date();

        if (this.isWebChatId(chatId)) {
            let rowsUnmarked = 0;
            if (typeof this.userDataModel.db?.collection === 'function') {
                const col = this.userDataModel.db.collection(WEB_CHAT_USERS);
                if (by === SYSTEM_MARK_BY) {
                    const blocked = await col.find({ webChatId: chatId, blocked: true }, { projection: { _id: 1, blockedBy: 1 } }).toArray();
                    this.refuseSystemUnmark(chatId, blocked.map((d) => d.blockedBy));
                }
                const res = await col.updateMany(
                    { webChatId: chatId, blocked: true },
                    {
                        $set: {
                            blocked: false,
                            fakeAttempts: 0,
                            unblockedAt: now,
                            unblockedBy: by,
                            lastSeenAt: now,
                        },
                        $unset: { blockedReason: '', blockedAt: '', blockedBy: '' },
                        $push: {
                            auditLog: {
                                $each: [{ action: 'unblock', at: now, operator: by, reason: reason || 'not fake' }],
                                $slice: -20,
                            },
                        },
                    } as any,
                );
                rowsUnmarked = res?.modifiedCount ?? 0;
            }
            await this.paymentProofs?.chatChanged(chatId);
            const mongo = { rowsUnmarked };
            const chatUnmark = await this.pgUnmarkOrThrow(chatId, by, reason, mongo);
            const postgres = { ...chatUnmark, linkedWeb: await this.unvoidLinkedWebProofs(chatId, by, reason) };
            this.logger.warn(`fake-payment unmark ${FakePaymentService.masked(chatId)} by ${by}: web ${rowsUnmarked}, pg ${JSON.stringify(postgres)}`);
            return { chatId, marked: false, mongo, postgres };
        }

        const rows = (await this.rows(chatId)).filter((r) => r.fakePaymentAt != null);
        if (by === SYSTEM_MARK_BY) this.refuseSystemUnmark(chatId, rows.map((r) => r.fakePaymentBy));
        const ops = rows.map((r) => {
            // The history keeps the mark: one made before the history existed gets its entry rebuilt from the fields.
            const history: FakePaymentHistoryEntry[] = [];
            if (!(r.fakePaymentHistory ?? []).some((h) => h.action === 'mark')) {
                history.push({ action: 'mark', by: r.fakePaymentBy ?? '', reason: r.fakePaymentReason ?? '', at: r.fakePaymentAt as Date, proofIds: r.fakePaymentProofIds ?? [] });
            }
            history.push({ action: 'unmark', by, reason, at: now, proofIds: r.fakePaymentProofIds ?? [] });
            // Restore a pre-mark value only where the row still holds what the mark wrote (canReply 0 / payAmount 0):
            // a hand unblock or a credit made while marked is kept, never overwritten by the stale pre-mark value.
            // payAmount never comes back above the row's current highestPayAmount. (A block written as canReply 0
            // while marked cannot be told apart from the mark's own 0; see design doc L10.)
            const prev = r.fakePaymentPrev ?? {};
            const restore: Record<string, number> = {};
            if (typeof prev.payAmount === 'number' && r.payAmount === 0) {
                const peak = r.highestPayAmount;
                restore.payAmount = typeof peak === 'number' ? Math.min(prev.payAmount, peak) : prev.payAmount;
            }
            if (typeof prev.canReply === 'number' && r.canReply === 0) restore.canReply = prev.canReply;
            return {
                updateOne: {
                    filter: { _id: r._id },
                    update: {
                        ...(Object.keys(restore).length ? { $set: restore } : {}),
                        $unset: { fakePaymentAt: '', fakePaymentBy: '', fakePaymentReason: '', fakePaymentPrev: '', fakePaymentProofIds: '' },
                        $push: { fakePaymentHistory: { $each: history } },
                    },
                },
            };
        });
        await this.writeRows(chatId, ops);
        const mongo = { rowsUnmarked: rows.length };

        const postgres = await this.pgUnmarkOrThrow(chatId, by, reason, mongo);
        this.logger.warn(`fake-payment unmark ${FakePaymentService.masked(chatId)} by ${by}: mongo ${rows.length}, pg ${JSON.stringify(postgres)}`);
        this.notify('info', 'Fake payment mark removed', chatId, by, reason, [
            { label: 'Persona rows restored', value: String(rows.length) },
            { label: 'Payments restored', value: `${postgres.unmarkedNow} (₹${postgres.amountRestored})` },
            { label: 'Payer-days given back', value: String(postgres.payerDays) },
        ]);
        return { chatId, marked: false, mongo, postgres };
    }

    /** The proof gate may lift only its own mark: any other marker on a marked row = 409, nothing written. */
    private refuseSystemUnmark(chatId: string, markers: unknown[]): void {
        if (markers.every((m) => m === SYSTEM_MARK_BY)) return;
        this.logger.warn(`fake-payment unmark ${FakePaymentService.masked(chatId)} by ${SYSTEM_MARK_BY} refused: marked by an operator`);
        throw new ConflictException({ message: 'Marked by an operator: the proof gate cannot unmark it.', chatId, reason: 'operator_mark' });
    }

    /**
     * "Not fake" from the payments review (the tg-chats Unblock). It lifts every block of the chat, then unblocks the
     * user in Telegram on every client of every persona row (Telegram chats only):
     *   1. An operator or proof-gate mark: the unmark (restore + Postgres, history kept).
     *   2. Then, always: every open fraud ask of the chat closed and canReply 1 + limitTime 0 on every row still muted,
     *      with an 'unmute' history entry on every row. Step 2 also runs after step 1 (fix 2026-12-30): a mark placed on
     *      top of a payment-check fraud block saves canReply 0 as the pre-mark value, so the unmark alone left those
     *      persona rows muted and the open fraud ask in place (tg-aut re-blocks from an open ask on the next touch).
     *   3. Telegram: tg-aut /unblockuser on each client (telegram-unblock.ts). Never throws: the DB unblock stands, the
     *      response names the clients that failed, and POST /fake-payment/:chatId/telegram-unblock retries them.
     * cheatCount is never written. Idempotent: nothing marked, muted or open = no DB write (source 'none').
     */
    async notFake(rawChatId: string, body: { by?: unknown; reason?: unknown } = {}) {
        const chatId = this.chatIdOrThrow(rawChatId);
        const by = clean(body.by, MAX_BY) || DEFAULT_BY;
        const reason = clean(body.reason, MAX_REASON);
        if (this.isWebChatId(chatId)) {
            const res = await this.unmark(chatId, { by, reason });
            return {
                ...res,
                source: res.mongo.rowsUnmarked > 0 ? ('operator_mark' as const) : ('none' as const),
                changed: res.mongo.rowsUnmarked > 0,
                rowsUnmuted: res.mongo.rowsUnmarked,
                asksClosed: [] as string[],
                telegram: { skipped: 'web_chat' as const, clients: [], ok: [], failed: [] } as TelegramUnblock,
            };
        }
        if ((await this.rows(chatId)).some((r) => r.fakePaymentAt != null)) {
            const res = await this.unmark(chatId, { by, reason });
            const lifted = await this.unmute(chatId, by, reason);
            const telegram = await this.telegramUnblock(chatId);
            return {
                ...res, source: 'operator_mark' as const, changed: true, rowsUnmuted: res.mongo.rowsUnmarked,
                rowsUnmutedAfterUnmark: lifted.rowsUnmuted, asksClosed: lifted.asksClosed, telegram,
            };
        }
        if (!this.paymentProofs) throw new ServiceUnavailableException('payment proofs service unavailable');
        const lifted = await this.unmute(chatId, by, reason);
        const telegram = await this.telegramUnblock(chatId);
        return { chatId, ...lifted, telegram };
    }

    /** Step 2 of notFake: close the chat's open fraud asks and unmute every row still at canReply 0. */
    private async unmute(chatId: string, by: string, reason: string) {
        const now = new Date();
        const closed = this.paymentProofs ? await this.paymentProofs.closeFraudAsks(chatId, by, now) : { proofIds: [] as string[], blocked: 0 };
        const rows = await this.rows(chatId);
        const muted = rows.filter((r) => r.canReply === 0);
        if (!muted.length && !closed.proofIds.length) {
            return { source: 'none' as const, changed: false, rowsUnmuted: 0, asksClosed: [] as string[] };
        }
        const source = closed.blocked > 0 ? 'fraud_block' as const : 'unknown' as const;
        const entry: FakePaymentHistoryEntry = { action: 'unmute', by, reason, at: now, proofIds: closed.proofIds, source };
        await this.writeRows(chatId, rows.map((r) => ({
            updateOne: {
                filter: { _id: r._id },
                update: {
                    ...(r.canReply === 0 ? { $set: { canReply: 1, limitTime: 0 } } : {}),
                    $push: { fakePaymentHistory: entry },
                },
            },
        })));
        this.logger.warn(`fake-payment not-fake ${FakePaymentService.masked(chatId)} by ${by}: ${source}, rows unmuted ${muted.length}, asks closed ${closed.proofIds.length}`);
        this.notify('info', 'Mute lifted (not fake)', chatId, by, reason, [
            { label: 'Source', value: source === 'fraud_block' ? 'payment check fraud block' : 'unknown' },
            { label: 'Persona rows unmuted', value: `${muted.length} of ${rows.length}` },
            { label: 'Fraud asks closed', value: String(closed.proofIds.length) },
        ]);
        return { source, changed: true, rowsUnmuted: muted.length, asksClosed: closed.proofIds };
    }

    /** HTTP for the Telegram step; a field so tests can replace it. */
    telegramGet: TelegramGet = defaultTelegramGet;

    /**
     * Step 3 of notFake, and the retry route: tg-aut /unblockuser on each client of the chat's persona rows (or only
     * the named clients). Read-only on our DB. Never throws on a client failure; a bad lookup returns an error entry.
     */
    async telegramUnblock(rawChatId: string, onlyClientIds?: unknown): Promise<TelegramUnblock> {
        const chatId = this.chatIdOrThrow(rawChatId);
        if (this.isWebChatId(chatId)) return { skipped: 'web_chat', clients: [], ok: [], failed: [] };
        const only = Array.isArray(onlyClientIds)
            ? onlyClientIds.filter((c): c is string => typeof c === 'string' && c.trim() !== '').map((c) => c.trim()).slice(0, 50)
            : undefined;
        let targets: TelegramClientRef[] = [];
        try {
            const profiles = (await this.rows(chatId)).map((r) => r.profile);
            const clients = typeof this.userDataModel.db?.collection === 'function'
                ? await this.userDataModel.db.collection(CLIENTS_COLLECTION).find({}, { projection: { _id: 0, clientId: 1, dbcoll: 1, repl: 1 } }).toArray() as unknown as TelegramClientRef[]
                : [];
            targets = clientsForProfiles(clients, profiles, only);
        } catch (e) {
            this.logger.warn(`fake-payment telegram-unblock ${FakePaymentService.masked(chatId)}: client lookup failed: ${maskDigitRuns((e as Error)?.message ?? e)}`);
            return { clients: [], ok: [], failed: [], error: 'client lookup failed' };
        }
        const res = await unblockOnClients(chatId, targets, this.telegramGet);
        this.logger.warn(`fake-payment telegram-unblock ${FakePaymentService.masked(chatId)}: ok [${res.ok.join(',')}] failed [${res.clients.filter((c) => !c.ok).map((c) => `${c.clientId}:${c.error}`).join(',')}]`);
        return res;
    }

    /** Audit trail in the ops channel. Fire-and-forget: the write already happened, a failed notice must not undo it. */
    private notify(severity: 'info' | 'warning' | 'error', title: string, chatId: string, by: string, reason: string, extra: { label: string; value: string }[]): void {
        try {
            const bots = getBotsServiceInstance();
            if (!bots) return;
            void bots.sendMessageByCategory(ChannelCategory.ACCOUNT_NOTIFICATIONS, {
                severity,
                title,
                fields: [
                    { label: 'Chat', value: chatId },
                    { label: 'By', value: by },
                    ...(reason ? [{ label: 'Reason', value: reason }] : []),
                    ...extra,
                ],
            }).catch((e: unknown) => this.logger.warn(`fake-payment notice failed: ${maskDigitRuns((e as Error)?.message ?? e)}`));
        } catch (e) {
            this.logger.warn(`fake-payment notice failed: ${maskDigitRuns((e as Error)?.message ?? e)}`);
        }
    }
}
