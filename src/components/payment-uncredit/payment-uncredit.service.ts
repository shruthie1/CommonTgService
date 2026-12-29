import {
    BadRequestException, ConflictException, HttpException, HttpStatus, Injectable, Logger, NotFoundException, Optional,
    ServiceUnavailableException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { UserData, UserDataDocument } from '../user-data/schemas/user-data.schema';
import { AnalyticsPgError, AnalyticsPgReader } from '../daily-analytics/analytics-pg.reader';
import { ChannelCategory } from '../bots/channel-category.enum';
import { getBotsServiceInstance } from '../../utils';
import { PaymentProofsService } from '../payment-proofs/payment-proofs.service';
import { moneyCredited, parseProofId, proofIdOf, proofLedgerChatId } from '../payment-proofs/payment-proofs.classify';
import { PAYMENT_PROOF_MODEL } from '../payment-proofs/schemas/payment-proof.schema';
import { amountOf, liveCall, planRecredit, planUncredit, UserDataUndo } from './uncredit.plan';
import {
    creditAmountOf, creditKeyOf, creditPipeline, creditRefusal, dailyPaidPipeline, HAND_CREDIT_SQL, istDayKey, servedRefsOf,
} from './hand-credit.plan';

/**
 * Uncredit = a supported void of ONE credited payment; Recredit undoes it (owner 2026-11-08;
 * tg-platform docs/design/2026-11-08-payment-uncredit.md). Generalises the manual void of payment_event 5060.
 *
 * Stores touched, in order: Postgres payment_void (row stays, voided_at set, payer taken back only when it was the
 * key's last counted payment), stats2 day marker, the proof profile's userData row, the proof (journal + review
 * stamp 'fake'). The proof's `uncredited` field is the journal: each step records its undo before the next starts,
 * so a failure is compensated in reverse, and a retry (Uncredit forward, Recredit backward) resumes from it.
 *
 * Not touched: other personas' rows, creditKeys / servedSha (tg-aut never re-credits the message or image),
 * cheatCount, canReply, fakePayment*, videos, callProgress, the chat-level fake mark.
 */
export const UNCREDIT_REASONS = ['resent', 'fake', 'duplicate', 'other'] as const;
export type UncreditReason = (typeof UNCREDIT_REASONS)[number];
const DEFAULT_BY = 'tg-chats';
const MAX_BY = 60;
const MAX_NOTE = 300;
/** No payment_event row yet for a proof served less than this long ago: the sink may still be flushing it. */
export const PG_ROW_GRACE_MS = 60 * 60_000;
/** A pending journal younger than this belongs to a request still running. */
export const PENDING_STALE_MS = 2 * 60_000;
/**
 * Proof rows expire with the paymentProofs createdAt TTL: 7 days until scripts/payment-proof-store-cleanup.cjs (tg-platform)
 * raises it, then 60 days. Uncredit and Recredit keep their undo journal on the row, so a row the TTL can remove
 * mid-request is refused instead (owner 2026-11-21: refuse rows older than 6 days; safe under both TTL values).
 */
export const PROOF_MAX_AGE_MS = 6 * 24 * 60 * 60_000;

interface PgVoid { status: 'voided' | 'already' | 'no_row' | 'ambiguous' | 'fake_marked'; payment_id: string | null; amount: number | null; day: string | null; payers_taken: boolean; payers_mobile: string | null }
interface PgUnvoid { status: 'unvoided' | 'not_voided' | 'fake_marked'; payment_id: string | null; amount: number | null; day: string | null; payers_given: boolean }

export interface PgUndo { status: PgVoid['status']; linked: boolean; paymentId: string | null; day: string | null; payersTaken: boolean }
export type Stats2Result = 'unset' | 'lowered' | 'unchanged' | 'missing';
export interface Stats2Undo { result: Stats2Result; docId?: unknown; day?: string | null; prev?: { dailyPaidCountedAt: unknown; dailyRevenueCounted: unknown }; after?: number }

export interface WebUserUndo {
    status: 'applied' | 'missing' | 'unchanged';
    docId?: unknown;
    deltaPaid: number;
    deltaCredits: number;
}

export interface UncreditJournal {
    state: 'pending' | 'done' | 'failed';
    at: Date;
    by: string;
    reason: UncreditReason;
    note: string;
    amount: number;
    undo: { pg?: PgUndo; stats2?: Stats2Undo; userData?: UserDataUndo; webUser?: WebUserUndo; review?: unknown };
}

/**
 * Credit by hand (owner 2026-12-26, Pulse "Credit" on a held screenshot): the proof's `handCredit` field is its
 * journal. Each step records what it did before the next starts, and a repeat Credit resumes from it.
 */
export interface HandCreditJournal {
    /** The owner overruled the bot's fake verdict. */
    confirmGenuine?: true;
    state: 'pending' | 'done' | 'failed';
    at: Date;
    by: string;
    amount: number;
    /** userData creditKeys entry (tg-aut screenshotCreditKey of this message and account). */
    key: string;
    stats2?: { day: string; payer: boolean; found: boolean };
    pg?: { status: string; paymentId: string | null; day: string | null };
    userData?: { status: 'applied' | 'duplicate' };
}

type ProofRow = {
    _id: unknown; proofId?: string; chatId: string; profile: string; clientId: string; mobile?: string; telegramMsgId: number; createdAt?: Date;
    amount?: number; creditAmount?: number; servedAt?: Date; verdict?: { outcome?: string; reasons?: string[] }; review?: unknown;
    reasons?: string[]; ask?: { kind?: string; reasons?: string[] }; utr?: string;
    uncredited?: UncreditJournal;
    handCredit?: HandCreditJournal;
    /** payment_event chat_id of this credit when it differs from chatId (linked web visitor; proofLedgerChatId). */
    ledgerChatId?: string;
};

function clean(value: unknown, max: number): string {
    return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function pgMessage(err: AnalyticsPgError | undefined): string {
    if (!err) return 'unknown error';
    return err.code ? `${err.message} (${err.code})` : err.message;
}

/** Credited money (payment-proofs.classify moneyCredited): a served 'repeat' DUPLICATE_UPDATE row is uncreditable too. */
export function isCredited(p: Pick<ProofRow, 'verdict' | 'servedAt' | 'creditAmount'>): boolean {
    return moneyCredited(p);
}

export function creditOf(p: Pick<ProofRow, 'creditAmount' | 'amount'>): number {
    return amountOf(p.creditAmount ?? p.amount);
}

function publicPart(j: UncreditJournal) {
    return { at: j.at, by: j.by, reason: j.reason, note: j.note, amount: j.amount };
}

class StepError extends Error {
    constructor(readonly step: 'postgres' | 'stats2' | 'userData' | 'proof', message: string) { super(message); }
}

function creditPublic(j: HandCreditJournal) {
    return { at: j.at, by: j.by, amount: j.amount };
}

const isDuplicateKey = (e: unknown): boolean => (e as { code?: unknown })?.code === 11000;

@Injectable()
export class PaymentUncreditService {
    private readonly logger = new Logger(PaymentUncreditService.name);

    constructor(
        @InjectModel(PAYMENT_PROOF_MODEL) private readonly proofModel: Model<any>,
        @InjectModel(UserData.name) private readonly userDataModel: Model<UserDataDocument>,
        private readonly pg: AnalyticsPgReader,
        @Optional() private readonly paymentProofs?: PaymentProofsService,
    ) {}

    private get proofs() { return this.proofModel.collection; }
    private get users() { return this.userDataModel.collection; }
    private get stats2() { return this.userDataModel.db.collection('stats2'); }
    /** The saved payee ids (`upi-ids`, flat keys), read fresh: an id added a moment ago counts. */
    private async ourUpiIds(): Promise<string[]> {
        const doc = await this.userDataModel.db.collection('upi-ids').findOne({}) as Record<string, unknown> | null;
        return Object.values(doc ?? {}).filter((v): v is string => typeof v === 'string' && v.includes('@'));
    }
    private get webUsers() {
        return typeof this.userDataModel.db?.collection === 'function'
            ? this.userDataModel.db.collection('webChatUsers')
            : null;
    }
    private isWebChatId(chatId: string): boolean { return /^web_[A-Za-z0-9_]{1,64}$/.test(chatId); }

    private async pgCall<T>(sql: string, params: unknown[]): Promise<{ row?: T; error?: string; kind?: string }> {
        let failure: AnalyticsPgError | undefined;
        const rows = await this.pg.query<T>(sql, params, (e) => { failure = e; });
        if (!rows) return { error: pgMessage(failure), kind: failure?.kind };
        return { row: rows[0] };
    }

    private async proofOrThrow(rawProofId: string): Promise<ProofRow> {
        const key = parseProofId(rawProofId);
        if (!key) throw new BadRequestException('proofId must be <clientId>-<chatId>-<telegramMsgId>');
        // Telegram message ids are per account: two receiving accounts of one client (a replacement in the slot) can
        // store two proof rows (mobile in the key) under one <clientId>-<chatId>-<msgId> id. Never guess which one
        // (review 2026-11-19 #003 finding 2): refuse until the id names the account.
        const rows = await this.proofs.find(
            { chatId: key.chatId, clientId: key.clientId, telegramMsgId: key.telegramMsgId },
            { projection: { shadow: 0, ocr: 0, imageHash: 0 }, limit: 2 },
        ).toArray() as unknown as ProofRow[];
        if (!rows.length) throw new NotFoundException('no such proof');
        if (rows.length > 1) {
            // One greppable line per refusal (owner 2026-11-19); chat masked to the last 4.
            this.logger.warn(`[proof-lookup] ambiguous_proof client ${key.clientId} chat ****${String(key.chatId).slice(-4)} msg ${key.telegramMsgId}: 2+ rows (receiving accounts), refused 409`);
            throw new ConflictException({
                code: 'ambiguous_proof',
                message: 'two receiving accounts of this client stored a payment with this message id: not changed; fix it by hand',
            });
        }
        return rows[0];
    }

    /**
     * Refuses a proof row older than 6 days, which a 7-day TTL may remove before the request ends (409
     * proof_too_old). One greppable line per branch, proof id masked to the chat's last 4.
     */
    private refuseIfTooOld(proof: ProofRow, action: 'uncredit' | 'recredit' | 'credit', nowMs: number): void {
        const masked = `${proof.clientId}-****${String(proof.chatId).slice(-4)}-${proof.telegramMsgId}`;
        const created = proof.createdAt ? new Date(proof.createdAt).getTime() : NaN;
        if (!Number.isFinite(created)) {
            // The TTL never removes a row without a valid createdAt date, so nothing can vanish mid-request.
            this.logger.warn(`payment-uncredit kind=age_unknown action=${action} proof=${masked}: no createdAt, allowed`);
            return;
        }
        const ageMs = nowMs - created;
        if (ageMs > PROOF_MAX_AGE_MS) {
            this.logger.warn(`payment-uncredit kind=refused reason=proof_too_old action=${action} proof=${masked} age_h=${Math.floor(ageMs / 3_600_000)}`);
            throw new ConflictException({
                code: 'proof_too_old',
                message: `this payment proof is older than 6 days and expires at 7 days: ${action.charAt(0).toUpperCase()}${action.slice(1)} refused; fix it by hand`,
            });
        }
    }

    private async setJournal(id: unknown, set: Record<string, unknown>): Promise<void> {
        await this.proofs.updateOne({ _id: id as any }, { $set: set });
    }

    private async unsetJournal(id: unknown, keys: string[]): Promise<void> {
        await this.proofs.updateOne({ _id: id as any }, { $unset: Object.fromEntries(keys.map((k) => [k, ''])) });
    }

    private async chatMarked(chatId: string): Promise<boolean> {
        if (this.isWebChatId(chatId)) {
            const col = this.webUsers;
            return col ? !!(await col.findOne({ webChatId: chatId, blocked: true }, { projection: { _id: 1 } })) : false;
        }
        return !!(await this.users.findOne({ chatId, fakePaymentAt: { $ne: null } }, { projection: { _id: 1 } }));
    }

    async uncredit(rawProofId: string, body: { reason?: unknown; note?: unknown; by?: unknown; force?: unknown } = {}, nowMs = Date.now()) {
        const reason = clean(body.reason, 20) as UncreditReason;
        if (!UNCREDIT_REASONS.includes(reason)) throw new BadRequestException(`reason must be ${UNCREDIT_REASONS.join('|')}`);
        const note = clean(body.note, MAX_NOTE);
        if (reason === 'other' && !note) throw new BadRequestException("reason 'other' needs a note");
        const by = clean(body.by, MAX_BY) || DEFAULT_BY;
        const force = body.force === true;

        const proof = await this.proofOrThrow(rawProofId);
        this.refuseIfTooOld(proof, 'uncredit', nowMs);
        const proofId = proofIdOf(proof);
        const A = creditOf(proof);
        if (!isCredited(proof) || !A || !proof.servedAt) throw new BadRequestException('this proof was not credited');
        if (proof.uncredited?.state === 'done') return { proofId, changed: false, uncredited: publicPart(proof.uncredited), ...this.answerOf(proof.uncredited) };
        if (proof.uncredited?.state === 'pending' && nowMs - new Date(proof.uncredited.at).getTime() < PENDING_STALE_MS) {
            throw new ConflictException({ code: 'uncredit_in_progress', message: 'another Uncredit of this payment is running' });
        }
        const isWeb = this.isWebChatId(proof.chatId);
        if (!isWeb && !this.pg.isEnabled()) throw new ServiceUnavailableException('analytics Postgres is not configured (ANALYTICS_DB_URL)');
        if (await this.chatMarked(proof.chatId)) {
            throw new ConflictException({ code: 'fake_marked', message: 'the chat is marked fake: no payment of it counts already' });
        }
        const user = isWeb ? null : await this.users.findOne({ chatId: proof.chatId, profile: proof.profile }) as Record<string, any> | null;
        const live = user ? liveCall(user.callProgress, nowMs) : null;
        if (live && !force) {
            throw new ConflictException({
                code: 'call_in_progress',
                message: `a show is playing in this chat right now (last heartbeat ${live.secondsSinceHeartbeat} s ago); Uncredit anyway treats it as delivered`,
                secondsSinceHeartbeat: live.secondsSinceHeartbeat,
            });
        }

        // Claim (or resume an earlier attempt that died: its journal says what is already done).
        let journal: UncreditJournal;
        const resumed = !!proof.uncredited;
        if (proof.uncredited) {
            journal = proof.uncredited;
            journal.at = new Date(nowMs);
            await this.setJournal(proof._id, { 'uncredited.state': 'pending', 'uncredited.at': new Date(nowMs) });
        } else {
            journal = { state: 'pending', at: new Date(nowMs), by, reason, note, amount: A, undo: { review: proof.review ?? null } };
            const claim = await this.proofs.updateOne({ _id: proof._id as any, uncredited: { $exists: false } }, { $set: { uncredited: journal } });
            if (!claim.modifiedCount) throw new ConflictException({ code: 'uncredit_in_progress', message: 'another Uncredit of this payment is running' });
        }

        let failedAt: StepError['step'] | null = null;
        let failure = '';
        try {
            // 3. Postgres (one statement, atomic). Web chats too (owner 2026-12-20): tg-aut writes web credits to
            // payment_event (persona = the proof's profile), so their void must leave revenue like a Telegram one. A web
            // row carries mobile 'web', so payment_void takes no Telegram payer for it. Postgres off: web goes on unlinked.
            // A linked visitor's row is booked under the Telegram chat id (proof.ledgerChatId, 2026-12-29): the void
            // addresses that row by proof id there; Mongo stays on the web path (webChatUsers, never Telegram userData).
            if (!journal.undo.pg && isWeb && !this.pg.isEnabled()) {
                journal.undo.pg = { status: 'no_row', linked: false, paymentId: null, day: null, payersTaken: false };
                await this.setJournal(proof._id, { 'uncredited.undo.pg': journal.undo.pg });
            }
            if (!journal.undo.pg) {
                const voidReason = note ? `${reason}: ${note}` : reason;
                const pg = await this.pgCall<PgVoid>(
                    `SELECT status, payment_id::text AS payment_id, amount, day::text AS day, payers_taken, payers_mobile
                       FROM payment_void($1, $2, $3, $4, $5::integer, $6::timestamptz, $7, $8)`,
                    [proofId, proofLedgerChatId(proof), proof.clientId, proof.profile, A, new Date(proof.servedAt).toISOString(), voidReason, by],
                );
                if (!pg.row) throw new StepError('postgres', pg.error ?? 'no row');
                // One greppable line per void result (owner 2026-11-19), the unlinked fallback included: voided / already
                // (linked by proof id or matched), ambiguous, no_row, fake_marked. Chat masked to the last 4.
                this.logger.warn(`[payment-void] ${pg.row.status} client ${proof.clientId} chat ****${String(proof.chatId).slice(-4)} msg ${proof.telegramMsgId} ₹${A} payment ${pg.row.payment_id ?? '-'} payers_taken=${!!pg.row.payers_taken}`);
                if (pg.row.status === 'fake_marked') {
                    await this.release(proof._id, journal);
                    throw new ConflictException({ code: 'fake_marked', message: 'the chat is marked fake in Postgres: no payment of it counts already' });
                }
                if (pg.row.status === 'ambiguous') {
                    await this.release(proof._id, journal);
                    throw new ConflictException({ code: 'ambiguous_match', message: 'more than one revenue row matches this payment (same chat, amount and minute): not uncredited; fix it by hand' });
                }
                if (pg.row.status === 'already' && !resumed) {
                    // Postgres holds a void for this proof that no journal of ours knows of (a manual void): going on
                    // would take the userData credit a second time.
                    await this.release(proof._id, journal);
                    throw new ConflictException({ code: 'already_voided', message: 'the revenue row of this payment is already voided outside tg-chats: not changed' });
                }
                if (pg.row.status === 'no_row' && nowMs - new Date(proof.servedAt).getTime() < PG_ROW_GRACE_MS) {
                    await this.release(proof._id, journal);
                    throw new ConflictException({ code: 'pg_row_pending', message: 'the payment is not in Postgres yet (sink flush); try again in a few minutes' });
                }
                journal.undo.pg = {
                    status: pg.row.status, linked: pg.row.status !== 'no_row', paymentId: pg.row.payment_id,
                    day: pg.row.day, payersTaken: !!pg.row.payers_taken,
                };
                await this.setJournal(proof._id, { 'uncredited.undo.pg': journal.undo.pg });
            }
            if (isWeb) {
                if (!journal.undo.stats2) {
                    journal.undo.stats2 = { result: 'unchanged' };
                    await this.setJournal(proof._id, { 'uncredited.undo.stats2': journal.undo.stats2 });
                }
                if (!journal.undo.webUser) {
                    journal.undo.webUser = await this.webUserVoid(proof, A, by, note ? `${reason}: ${note}` : reason, new Date(nowMs))
                        .catch((e) => { throw new StepError('userData', (e as Error).message); });
                    await this.setJournal(proof._id, { 'uncredited.undo.webUser': journal.undo.webUser });
                }
            } else {
                // 4. stats2 day marker.
                if (!journal.undo.stats2) {
                    journal.undo.stats2 = await this.stats2Void(proof, journal.undo.pg, A).catch((e) => { throw new StepError('stats2', (e as Error).message); });
                    await this.setJournal(proof._id, { 'uncredited.undo.stats2': journal.undo.stats2 });
                }
                // 5. userData (the proof's profile row only).
                if (!journal.undo.userData) {
                    journal.undo.userData = await this.userDataVoid(proof, A, live && force).catch((e) => { throw new StepError('userData', (e as Error).message); });
                    await this.setJournal(proof._id, { 'uncredited.undo.userData': journal.undo.userData });
                }
            }
            // 6. proof: done + review stamp 'fake'.
            const done = await this.proofs.updateOne(
                { _id: proof._id as any, 'uncredited.state': 'pending' },
                { $set: { 'uncredited.state': 'done', review: { decision: 'fake', at: new Date(nowMs) } } },
            ).catch((e) => { throw new StepError('proof', (e as Error).message); });
            if (!done.matchedCount) throw new StepError('proof', 'journal changed during the uncredit');
            journal.state = 'done';
        } catch (err) {
            if (!(err instanceof StepError)) throw err;
            failedAt = err.step;
            failure = err.message;
        }

        if (failedAt) {
            this.logger.error(`uncredit ${proofId}: ${failedAt} failed: ${failure}; compensating`);
            let compensated = false;
            try {
                await this.undoSteps(proof._id, journal, proofLedgerChatId(proof), proofId);
                await this.release(proof._id, journal);
                compensated = true;
            } catch (e) {
                this.logger.error(`uncredit ${proofId}: compensation failed: ${(e as Error)?.message ?? e}`);
                await this.setJournal(proof._id, { 'uncredited.state': 'failed' }).catch(() => undefined);
            }
            await this.cacheChanged(proof.chatId);
            this.notify('error', `Uncredit FAILED at ${failedAt}${compensated ? ' (undone)' : ' (NOT undone: repeat Uncredit or Recredit)'}`, proof, by, [
                { label: 'Error', value: failure },
            ]);
            throw new HttpException(
                { code: 'step_failed', message: `Uncredit failed at ${failedAt}: ${failure}`, failedAt, compensated, proofId },
                HttpStatus.BAD_GATEWAY,
            );
        }

        await this.cacheChanged(proof.chatId);
        const answer = this.answerOf(journal);
        this.logger.warn(`uncredit ${proofId} by ${by} (${reason}) ₹${A}: ${JSON.stringify(answer)}`);
        this.notify('warning', `Payment uncredited (₹${A})`, proof, by, [
            { label: 'Reason', value: note ? `${reason}: ${note}` : reason },
            { label: 'Postgres', value: `${answer.postgres.status}${answer.postgres.payersTaken ? ', payer taken back' : ''}` },
            { label: 'userData', value: answer.userData.status },
        ]);
        return { proofId, changed: true, uncredited: publicPart(journal), ...answer };
    }

    async recredit(rawProofId: string, body: { by?: unknown } = {}, nowMs = Date.now()) {
        const by = clean(body.by, MAX_BY) || DEFAULT_BY;
        const proof = await this.proofOrThrow(rawProofId);
        this.refuseIfTooOld(proof, 'recredit', nowMs);
        const proofId = proofIdOf(proof);
        const journal = proof.uncredited;
        if (!journal) return { proofId, changed: false };
        if (journal.state === 'pending' && nowMs - new Date(journal.at).getTime() < PENDING_STALE_MS) {
            throw new ConflictException({ code: 'uncredit_in_progress', message: 'an Uncredit of this payment is running' });
        }
        if (journal.undo.pg?.linked && !this.pg.isEnabled()) throw new ServiceUnavailableException('analytics Postgres is not configured (ANALYTICS_DB_URL)');
        if (await this.chatMarked(proof.chatId)) {
            throw new ConflictException({ code: 'fake_marked', message: 'the chat is marked fake: unmark it first' });
        }
        const before = { pg: journal.undo.pg, stats2: journal.undo.stats2, userData: journal.undo.userData };
        let userData: { status: string; restored: string[]; skipped: string[] } = { status: before.userData?.status ?? 'none', restored: [], skipped: [] };
        let stats2: string = 'unchanged';
        let postgres: Record<string, unknown> = { status: before.pg ? 'skipped' : 'none' };
        try {
            const r = await this.undoSteps(proof._id, journal, proofLedgerChatId(proof), proofId);
            userData = r.userData ?? userData;
            stats2 = r.stats2 ?? stats2;
            postgres = r.postgres ?? postgres;
        } catch (err) {
            if (err instanceof HttpException) throw err;
            this.logger.error(`recredit ${proofId}: ${(err as Error)?.message ?? err}`);
            await this.paymentProofs?.chatChanged(proof.chatId);
            throw new HttpException({ code: 'step_failed', message: `Recredit failed: ${(err as Error)?.message ?? err}; repeat Recredit`, proofId }, HttpStatus.BAD_GATEWAY);
        }
        const review = journal.undo.review;
        await this.proofs.updateOne({ _id: proof._id as any }, {
            $unset: { uncredited: '', ...(review ? {} : { review: '' }) },
            ...(review ? { $set: { review } } : {}),
            $push: { uncreditHistory: { ...publicPart(journal), recreditedAt: new Date(nowMs), recreditedBy: by } },
        } as any);
        await this.cacheChanged(proof.chatId);
        this.logger.warn(`recredit ${proofId} by ${by}: userData ${JSON.stringify(userData)}, stats2 ${stats2}, pg ${JSON.stringify(postgres)}`);
        this.notify('info', `Payment recredited (₹${journal.amount})`, proof, by, [
            { label: 'Postgres', value: String(postgres.status) },
            { label: 'userData', value: `${userData.status}${userData.skipped.length ? `, kept ${userData.skipped.join(', ')}` : ''}` },
        ]);
        return { proofId, changed: true, postgres, stats2, userData };
    }

    /**
     * Credit one held screenshot by hand (owner 2026-12-26): the owner checked the bank. Leaves what a tg-aut screenshot
     * credit leaves, so tg-aut never credits this payment again and Uncredit works on it:
     *   1. proof: servedAt / servedSha / servedUtr / servedRefs / creditAmount (tg-db markServed; claimed only while
     *      servedAt is absent, so a race with the bot's own credit credits once; the unique servedSha / servedUtr /
     *      servedRefs indexes refuse a file or UTR another screenshot was credited with), with the `handCredit` journal;
     *   2. stats2 day marker (tg-db markDailyPaid); its pre-image decides the day's payer;
     *   3. Postgres payment_event (source 'screenshot', ts = servedAt, proof_id) + daily_client / daily_mobile counters;
     *   4. userData of the proof's persona: tg-db creditPayment (creditKeys, payAmount, lifetimePaid / lifetimeCredits,
     *      first / lastPaidAt) and highestPayAmount raised to the payment (hand-credit.plan creditPipeline).
     * A receipt refused only as UPI_NOT_OURS may be credited once its payee id is in `upi-ids` (hand-credit.plan).
     * `confirmGenuine: true` = the owner checked the bank and overrules a fraud_ask / fake_blocked verdict (kept in the journal).
     * Records money only: no message to the user, no call. Idempotent: a done credit answers changed:false; a failed one
     * resumes on the next Credit. 409 already_credited | credit_in_progress | fake_marked | blocked | no_user_row |
     * fake_verdict | not_held | amount_missing | over_limit | amount_too_small | proof_too_old; 502 step_failed.
     */
    async credit(rawProofId: string, body: { by?: unknown; confirmGenuine?: unknown } = {}, nowMs = Date.now()) {
        const by = clean(body.by, MAX_BY) || DEFAULT_BY;
        const proof = await this.proofOrThrow(rawProofId);
        this.refuseIfTooOld(proof, 'credit', nowMs);
        const proofId = proofIdOf(proof);
        const masked = `${proof.clientId}-****${String(proof.chatId).slice(-4)}-${proof.telegramMsgId}`;
        const refuse = (code: string, message: string): never => {
            this.logger.warn(`payment-credit kind=refused reason=${code} proof=${masked}`);
            throw new ConflictException({ code, message });
        };
        if (this.isWebChatId(proof.chatId)) throw new BadRequestException('web chat payments are credited in the web chat tools, not here');
        const held = proof.handCredit;
        const confirmGenuine = body.confirmGenuine === true;
        if (held?.state === 'done') return { proofId, changed: false, credited: creditPublic(held) };
        if (held?.state === 'pending' && nowMs - new Date(held.at).getTime() < PENDING_STALE_MS) {
            refuse('credit_in_progress', 'another Credit of this payment is running');
        }
        if (!held && (proof.servedAt || isCredited(proof) || proof.uncredited)) {
            refuse('already_credited', 'this payment was already credited (Uncredit / Recredit it instead)');
        }
        if (!held) {
            const why = creditRefusal(proof, await this.ourUpiIds(), confirmGenuine);
            if (why) refuse(why.code, why.message);
        }
        if (!this.pg.isEnabled()) throw new ServiceUnavailableException('analytics Postgres is not configured (ANALYTICS_DB_URL)');
        if (await this.chatMarked(proof.chatId)) refuse('fake_marked', 'the chat is marked fake: no payment of it counts');
        const user = await this.users.findOne({ chatId: proof.chatId, profile: proof.profile }, { projection: { canReply: 1 } }) as Record<string, any> | null;
        if (!user) refuse('no_user_row', "the persona has no conversation row for this user: nothing to credit");
        if (user!.canReply === 0) refuse('blocked', 'the user is blocked: unblock first');
        if (!held) {
            const fake = await this.pgCall<{ fake: boolean }>('SELECT EXISTS (SELECT 1 FROM payment_event x WHERE x.chat_id = $1 AND x.is_fake) AS fake', [proof.chatId]);
            if (!fake.row) throw new ServiceUnavailableException(`analytics Postgres: ${fake.error ?? 'no row'}`);
            if (fake.row.fake) refuse('fake_marked', 'the chat is marked fake in Postgres: no payment of it counts');
        }

        // Claim: the same served fields tg-aut's claim writes, only while no credit holds the row.
        let journal: HandCreditJournal;
        if (held) {
            journal = { ...held, state: 'pending', at: new Date(nowMs) };
            await this.setJournal(proof._id, { 'handCredit.state': 'pending', 'handCredit.at': journal.at });
        } else {
            const A = creditAmountOf(proof);
            journal = { state: 'pending', at: new Date(nowMs), by, amount: A, key: creditKeyOf(proof.telegramMsgId, { clientId: proof.clientId, mobile: proof.mobile }), ...(confirmGenuine ? { confirmGenuine: true as const } : {}) };
            const txn = await this.proofs.findOne({ _id: proof._id as any }, { projection: { 'ocr.txnId': 1 } }) as { ocr?: { txnId?: unknown } } | null;
            const refs = servedRefsOf({ utr: proof.utr, txnId: txn?.ocr?.txnId });
            let claimed = false;
            try {
                const r = await this.proofs.updateOne(
                    { _id: proof._id as any, servedAt: { $exists: false }, uncredited: { $exists: false }, handCredit: { $exists: false } },
                    [{ $set: {
                        servedAt: journal.at, servedService: 'other', servedUtr: '$utr', servedSha: '$imageSha256',
                        creditAmount: { $literal: A }, ...(refs.length ? { servedRefs: { $literal: refs } } : {}),
                        handCredit: { $literal: journal },
                    } }] as any,
                );
                claimed = r.modifiedCount > 0;
            } catch (e) {
                if (isDuplicateKey(e)) refuse('already_credited', 'another screenshot with this file or UTR was already credited');
                throw e;
            }
            if (!claimed) {
                const now = await this.proofs.findOne({ _id: proof._id as any }, { projection: { servedAt: 1, handCredit: 1 } }) as ProofRow | null;
                refuse(now?.handCredit ? 'credit_in_progress' : 'already_credited', now?.handCredit ? 'another Credit of this payment is running' : 'the bot credited this payment a moment ago');
            }
        }

        const servedAt = await this.proofs.findOne({ _id: proof._id as any }, { projection: { servedAt: 1 } }) as { servedAt?: Date } | null;
        const servedMs = servedAt?.servedAt ? new Date(servedAt.servedAt).getTime() : nowMs;
        const A = journal.amount;
        let failedAt: StepError['step'] | null = null;
        let failure = '';
        try {
            if (!journal.stats2) {
                const day = istDayKey(servedMs);
                const pre = await this.stats2.findOneAndUpdate(
                    { chatId: proof.chatId, profile: proof.profile, client: proof.clientId },
                    dailyPaidPipeline(day, A) as any,
                    { upsert: false, returnDocument: 'before', projection: { dailyPaidCountedAt: 1, dailyRevenueCounted: 1 } },
                ).catch((e) => { throw new StepError('stats2', (e as Error).message); }) as Record<string, any> | null;
                // tg-aut: no stats2 row = first payment today by definition (recordPaymentAttribution).
                journal.stats2 = { day, payer: !pre || pre.dailyPaidCountedAt !== day, found: !!pre };
                await this.setJournal(proof._id, { 'handCredit.stats2': journal.stats2 });
            }
            if (!journal.pg) {
                const pg = await this.pgCall<{ status: string; payment_id: string | null; day: string | null }>(HAND_CREDIT_SQL, [
                    proof.chatId, proof.clientId, proof.profile, A, String(proof.mobile ?? '').trim() || null, proofId,
                    new Date(servedMs).toISOString(), journal.stats2.payer ? 1 : 0,
                ]);
                if (!pg.row) throw new StepError('postgres', pg.error ?? 'no row');
                if (pg.row.status === 'fake_marked') throw new StepError('postgres', 'the chat was marked fake in Postgres during the credit');
                journal.pg = { status: pg.row.status, paymentId: pg.row.payment_id, day: pg.row.day };
                this.logger.warn(`[payment-credit] ${pg.row.status} client ${proof.clientId} chat ****${String(proof.chatId).slice(-4)} msg ${proof.telegramMsgId} ₹${A} payment ${pg.row.payment_id ?? '-'} payer=${journal.stats2.payer}`);
                await this.setJournal(proof._id, { 'handCredit.pg': journal.pg });
            }
            if (!journal.userData) {
                const before = await this.users.findOneAndUpdate(
                    { chatId: proof.chatId, profile: proof.profile },
                    creditPipeline(journal.key, A, servedMs) as any,
                    { upsert: false, returnDocument: 'before', projection: { creditKeys: 1 } },
                ).catch((e) => { throw new StepError('userData', (e as Error).message); }) as Record<string, any> | null;
                if (!before) throw new StepError('userData', 'no userData row for this persona');
                const seen = Array.isArray(before.creditKeys) && before.creditKeys.includes(journal.key);
                journal.userData = { status: seen ? 'duplicate' : 'applied' };
                await this.setJournal(proof._id, { 'handCredit.userData': journal.userData });
            }
            const done = await this.proofs.updateOne(
                { _id: proof._id as any, 'handCredit.state': 'pending' },
                { $set: { 'handCredit.state': 'done' } },
            ).catch((e) => { throw new StepError('proof', (e as Error).message); });
            if (!done.matchedCount) throw new StepError('proof', 'journal changed during the credit');
            journal.state = 'done';
        } catch (err) {
            if (!(err instanceof StepError)) throw err;
            failedAt = err.step;
            failure = err.message;
        }

        await this.cacheChanged(proof.chatId);
        if (failedAt) {
            this.logger.error(`credit ${proofId}: ${failedAt} failed: ${failure}`);
            await this.setJournal(proof._id, { 'handCredit.state': 'failed' }).catch(() => undefined);
            this.notify('error', `Credit FAILED at ${failedAt} (press Credit again to finish)`, proof, by, [{ label: 'Error', value: failure }]);
            throw new HttpException(
                { code: 'step_failed', message: `Credit failed at ${failedAt}: ${failure}; press Credit again to finish`, failedAt, compensated: false, proofId },
                HttpStatus.BAD_GATEWAY,
            );
        }
        const answer = {
            postgres: { status: journal.pg?.status ?? null, paymentId: journal.pg?.paymentId ?? null, day: journal.pg?.day ?? null, payer: !!journal.stats2?.payer },
            stats2: journal.stats2?.found ? 'marked' : 'missing',
            userData: journal.userData?.status ?? null,
        };
        this.logger.warn(`credit ${proofId} by ${by} ₹${A}: ${JSON.stringify(answer)}`);
        this.notify('info', `Payment credited by hand (₹${A})`, proof, by, [
            ...(journal.confirmGenuine ? [{ label: 'Bot verdict', value: 'overruled: checked as genuine' }] : []),
            { label: 'Postgres', value: `${answer.postgres.status}${answer.postgres.payer ? ', payer counted' : ''}` },
            { label: 'userData', value: String(answer.userData) },
        ]);
        return { proofId, changed: true, credited: creditPublic(journal), ...answer };
    }

    private answerOf(j: UncreditJournal) {
        const pg = j.undo.pg;
        const ud = j.undo.userData;
        const wu = j.undo.webUser;
        return {
            postgres: { status: pg?.status ?? null, paymentId: pg?.paymentId ?? null, linked: !!pg?.linked, payersTaken: !!pg?.payersTaken, day: pg?.day ?? null },
            stats2: j.undo.stats2?.result ?? 'unchanged',
            userData: wu
                ? { status: wu.status, set: {}, inc: { totalPaid: -wu.deltaPaid, callCredits: -wu.deltaCredits } }
                : { status: ud?.status ?? 'unchanged', set: ud?.after ?? {}, inc: ud?.inc ?? {} },
        };
    }

    private async webUserVoid(proof: ProofRow, A: number, by: string, reason: string, now: Date): Promise<WebUserUndo> {
        const col = this.webUsers;
        if (!col) return { status: 'missing', deltaPaid: 0, deltaCredits: 0 };
        const clientId = String(proof.clientId || '').toLowerCase();
        const doc = await col.findOne({ webChatId: proof.chatId, clientId }) as Record<string, any> | null;
        if (!doc) return { status: 'missing', deltaPaid: 0, deltaCredits: 0 };
        const curPaid = Math.max(0, Number(doc.totalPaid) || 0);
        const curCredits = Math.max(0, Number(doc.callCredits) || 0);
        const creditsToRevoke = A >= 100 ? 2 : 1;
        const deltaPaid = Math.min(curPaid, A);
        const deltaCredits = Math.min(curCredits, creditsToRevoke);
        if (deltaPaid === 0 && deltaCredits === 0) return { status: 'unchanged', docId: doc._id, deltaPaid: 0, deltaCredits: 0 };
        const r = await col.updateOne(
            { _id: doc._id, totalPaid: doc.totalPaid, callCredits: doc.callCredits },
            {
                $set: { totalPaid: curPaid - deltaPaid, callCredits: curCredits - deltaCredits, lastSeenAt: now },
                $push: {
                    auditLog: {
                        $each: [{ action: 'uncredit', at: now, operator: by, reason, deltaCredits: -deltaCredits, deltaAmount: -deltaPaid }],
                        $slice: -20,
                    },
                },
            } as any,
        );
        if (!r.matchedCount) throw new Error('webChatUsers changed during the uncredit');
        return { status: 'applied', docId: doc._id, deltaPaid, deltaCredits };
    }

    /** Drop the claim (nothing of the uncredit remains). */
    private async release(id: unknown, journal: UncreditJournal): Promise<void> {
        await this.proofs.updateOne({ _id: id as any, 'uncredited.at': journal.at } as any, { $unset: { uncredited: '' } });
    }

    private async cacheChanged(chatId: string): Promise<void> {
        await this.paymentProofs?.chatChanged(chatId);
        await this.paymentProofs?.proofsChanged(chatId);
    }

    /** stats2 rules (design section 6): D = the voided row's IST day. */
    private async stats2Void(proof: ProofRow, pg: PgUndo | undefined, A: number): Promise<Stats2Undo> {
        const doc = await this.stats2.findOne({ chatId: proof.chatId, profile: proof.profile, client: proof.clientId }) as Record<string, any> | null;
        if (!doc) return { result: 'missing' };
        const day = pg?.linked ? pg.day : null;
        if (!day || doc.dailyPaidCountedAt !== day) return { result: 'unchanged' };
        const prev = { dailyPaidCountedAt: doc.dailyPaidCountedAt, dailyRevenueCounted: doc.dailyRevenueCounted ?? null };
        const guard = { _id: doc._id, dailyPaidCountedAt: day, dailyRevenueCounted: prev.dailyRevenueCounted };
        if (pg!.payersTaken) {
            const r = await this.stats2.updateOne(guard, { $unset: { dailyPaidCountedAt: '', dailyRevenueCounted: '' } });
            if (!r.matchedCount) throw new Error('stats2 changed during the uncredit');
            return { result: 'unset', docId: doc._id, day, prev };
        }
        const after = Math.max(0, amountOf(prev.dailyRevenueCounted) - A);
        const r = await this.stats2.updateOne(guard, { $set: { dailyRevenueCounted: after } });
        if (!r.matchedCount) throw new Error('stats2 changed during the uncredit');
        return { result: 'lowered', docId: doc._id, day, prev, after };
    }

    private async userDataVoid(proof: ProofRow, A: number, forceDelivered: boolean): Promise<UserDataUndo> {
        const row = await this.users.findOne({ chatId: proof.chatId, profile: proof.profile }) as Record<string, any> | null;
        if (!row) return { status: 'missing' };
        const others = (await this.proofs.find(
            { chatId: proof.chatId, profile: proof.profile, clientId: proof.clientId, _id: { $ne: proof._id as any } },
            { projection: { amount: 1, creditAmount: 1, servedAt: 1, 'verdict.outcome': 1, 'uncredited.state': 1 } },
        ).toArray() as ProofRow[])
            .filter((p) => isCredited(p) && !p.uncredited)
            .map(creditOf);
        const plan = planUncredit(row, { amount: A, servedAtMs: new Date(proof.servedAt!).getTime(), others, forceDelivered });
        if (plan.undo.status === 'unchanged') return plan.undo;
        const update: Record<string, unknown> = {};
        if (Object.keys(plan.set).length) update.$set = plan.set;
        if (Object.keys(plan.inc).length) update.$inc = plan.inc;
        const r = await this.users.updateOne({ _id: row._id, ...plan.guard }, update);
        if (!r.matchedCount) throw new Error('userData changed during the uncredit');
        return plan.undo;
    }

    /**
     * Undo what the journal holds, newest first (userData, stats2, Postgres), $unset-ing each journal key right after
     * its step so a retry resumes where it stopped. Shared by Recredit and the Uncredit compensation.
     */
    /** `ledgerChat` = the payment_event chat_id of the proof's credit (proofLedgerChatId). */
    private async undoSteps(id: unknown, journal: UncreditJournal, ledgerChat: string, proofId: string) {
        const out: { userData?: { status: string; restored: string[]; skipped: string[] }; stats2?: string; postgres?: Record<string, unknown> } = {};
        const wu = journal.undo.webUser;
        if (wu) {
            if (wu.status === 'applied' && wu.docId) {
                const col = this.webUsers;
                if (col) {
                    const r = await col.updateOne(
                        { _id: wu.docId as any },
                        {
                            $inc: { totalPaid: wu.deltaPaid, callCredits: wu.deltaCredits },
                            $set: { lastSeenAt: new Date() },
                        },
                    );
                    out.userData = r.matchedCount
                        ? { status: 'restored', restored: ['totalPaid', 'callCredits'], skipped: [] }
                        : { status: 'missing', restored: [], skipped: [] };
                } else {
                    out.userData = { status: 'missing', restored: [], skipped: [] };
                }
            } else {
                out.userData = { status: wu.status, restored: [], skipped: [] };
            }
            await this.unsetJournal(id, ['uncredited.undo.webUser']);
            delete journal.undo.webUser;
        }
        const ud = journal.undo.userData;
        if (ud) {
            if (ud.status === 'applied') {
                const row = await this.users.findOne({ _id: ud.rowId as any }) as Record<string, any> | null;
                if (row) {
                    const plan = planRecredit(row, ud);
                    if (Object.keys(plan.update).length) {
                        const r = await this.users.updateOne(plan.filter, plan.update);
                        if (!r.matchedCount) throw new Error('userData changed during the recredit; repeat');
                    }
                    out.userData = { status: 'restored', restored: plan.restored, skipped: plan.skipped };
                } else {
                    out.userData = { status: 'missing', restored: [], skipped: [] };
                }
            } else {
                out.userData = { status: ud.status, restored: [], skipped: [] };
            }
            await this.unsetJournal(id, ['uncredited.undo.userData']);
            delete journal.undo.userData;
        }
        const st = journal.undo.stats2;
        if (st) {
            out.stats2 = 'unchanged';
            if (st.result === 'unset' && st.prev) {
                // Only while the marker is still unset: a genuine payment after the void already counted the day.
                const r = await this.stats2.updateOne({ _id: st.docId as any, dailyPaidCountedAt: { $exists: false } }, { $set: st.prev });
                out.stats2 = r.matchedCount ? 'restored' : 'kept';
            } else if (st.result === 'lowered' && st.prev) {
                const r = await this.stats2.updateOne(
                    { _id: st.docId as any, dailyPaidCountedAt: st.day, dailyRevenueCounted: st.after },
                    { $set: { dailyRevenueCounted: st.prev.dailyRevenueCounted } },
                );
                out.stats2 = r.matchedCount ? 'restored' : 'kept';
            }
            await this.unsetJournal(id, ['uncredited.undo.stats2']);
            delete journal.undo.stats2;
        }
        const pg = journal.undo.pg;
        if (pg) {
            if (pg.linked) {
                const r = await this.pgCall<PgUnvoid>(
                    `SELECT status, payment_id::text AS payment_id, amount, day::text AS day, payers_given FROM payment_unvoid($1, $2)`,
                    [proofId, ledgerChat],
                );
                if (!r.row) throw new Error(`Postgres: ${r.error}`);
                if (r.row.status === 'fake_marked') {
                    throw new ConflictException({ code: 'fake_marked', message: 'the chat is marked fake in Postgres: unmark it, then Recredit again' });
                }
                out.postgres = { status: r.row.status, paymentId: r.row.payment_id, payersGiven: !!r.row.payers_given, day: r.row.day };
            } else {
                out.postgres = { status: 'not_linked' };
            }
            await this.unsetJournal(id, ['uncredited.undo.pg']);
            delete journal.undo.pg;
        }
        return out;
    }

    /** Audit trail in the ops channel. Fire-and-forget. */
    private notify(severity: 'info' | 'warning' | 'error', title: string, proof: ProofRow, by: string, extra: { label: string; value: string }[]): void {
        try {
            const bots = getBotsServiceInstance();
            if (!bots) return;
            void bots.sendMessageByCategory(ChannelCategory.ACCOUNT_NOTIFICATIONS, {
                severity,
                title,
                fields: [
                    { label: 'Chat', value: proof.chatId },
                    { label: 'Client / persona', value: `${proof.clientId} / ${proof.profile}` },
                    { label: 'Proof', value: proofIdOf(proof) },
                    { label: 'By', value: by },
                    ...extra,
                ],
            }).catch((e: unknown) => this.logger.warn(`uncredit notice failed: ${(e as Error)?.message ?? e}`));
        } catch (e) {
            this.logger.warn(`uncredit notice failed: ${(e as Error)?.message ?? e}`);
        }
    }
}
