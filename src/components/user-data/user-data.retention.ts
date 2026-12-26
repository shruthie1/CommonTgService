import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import * as mongoose from 'mongoose';
import type { Model } from 'mongoose';
import * as os from 'os';
import * as path from 'path';
import { UserData, UserDataDocument } from './schemas/user-data.schema';
import { AnalyticsPgReader, type AnalyticsPgError } from '../daily-analytics/analytics-pg.reader';
import { PAYMENT_PROOF_COLLECTION } from '../payment-proofs/schemas/payment-proof.schema';
import { FreeSpaceCheck, statfsFreeSpace, writeVerifiedArchive } from './user-data.archive';

/**
 * Nightly userData clean-up of idle people who never paid (owner 2026-12-25, a narrow exception to "never delete
 * records"). Run by AppService.runUserDataRetention from the UMS scheduler, claimed once per IST day.
 *
 * A row is removed when it is idle 30+ days on its own persona (numeric lastMsgTimeStamp > 0; owner 2026-12-25: idle
 * is judged per row, an active row on another persona stays untouched and does not keep it), AND the person (every
 * persona row of the chatId, active or idle) carries no marker (personMarker: payment, service, owed, blocked,
 * limitTime in the future, fake, grace), AND no paymentProofs row of any outcome, no transactions row, no
 * paymentProofLedger row, no `<clientId>::owed` events row and no Postgres payment_event row exists for the chatId.
 * A check that cannot be read throws: before the first delete that removes nothing; later it stops the run.
 *
 * Order: choose (all checks; only ids are held) -> per part of at most RETENTION_ARCHIVE_ROWS rows (whole chats):
 * archive the part's full rows to its own verified file, then per batch of chats: recheck everything, then delete each
 * row by _id + the archived lastMsgTimeStamp + updatedAt + the full row predicate again. Parts bound the memory: the
 * first live run (2026-12-26) held all 10,000 full rows plus their archive copies at once and pm2 killed ums over its
 * 300 MB limit after the first delete batch.
 * Remaining window: a write to another persona row, or a new payment record, between a batch's recheck and its
 * bulkWrite; and a write to the row itself that leaves lastMsgTimeStamp, updatedAt and every predicate field unchanged
 * between the batch's full-row re-read and its bulkWrite (one round trip, milliseconds). A row that differs in any
 * field from its archived copy at the re-read is kept.
 *
 * Known side effects (accepted, not fixed): a person who returns to a persona whose row was removed is greeted as new
 * there and can add a second 'dm' conversion; monitor cohorts (monitor-mongo.ts userCohortPipeline, rows by creation
 * day) lose removed rows, so cohort size / conversion of days older than ~30 days drop; tg-aut textedClientCount's
 * "All time" persona list (display only) gets shorter. Closed-day new-user counts come from Postgres daily_client.
 * Restore: scripts/restore-userdata-archive.cjs.
 *
 * Owed nothing: tg-platform payments/ladder.ts owes a show only when payAmount >= PAID_MIN or the highest payment
 * reaches a tier (tierFor(highest) non-null, highest = max(highestPayAmount, min(payAmount, ...))); showsPaidTo is
 * bought only by a payment. A row with payAmount and highestPayAmount absent or <= 0 is owed nothing; showsPaidTo > 0
 * is kept anyway.
 */
export const RETENTION_IDLE_MS = 30 * 24 * 60 * 60 * 1000;
/** Rows deleted per night at most. */
export const RETENTION_NIGHTLY_CAP = 10_000;
/** Rows per delete batch (whole chats; a batch may hold fewer). */
export const RETENTION_BATCH_ROWS = 200;
/** Pause between delete batches: the database is throttled and serves live payments. */
export const RETENTION_BATCH_PAUSE_MS = 3_000;
/**
 * Full rows archived and deleted per part (whole chats; one archive file per part). Measured in-process on 10,000
 * synthetic rows shaped like the live archive: one 10,000-row part peaked ~77 MB heap / ~100-130 MB RSS above base.
 */
export const RETENTION_ARCHIVE_ROWS = 1_000;
/** Chats checked per read while choosing. */
export const RETENTION_CHECK_CHATS = 200;
/** Disk that must stay free after the archive write. */
export const RETENTION_MIN_FREE_BYTES = 512 * 1024 * 1024;
/**
 * Archive folder: the process user's home (/root on the VMs), outside the bundle folder (<cwd>/src/services) and
 * outside the server repo checkout that git pull updates (/root/helpers). Files are never deleted by code.
 */
export const RETENTION_ARCHIVE_DIR = path.join(os.homedir(), 'tg-archives', 'userdata-retention');

export const PAYMENT_PROOF_LEDGER_COLLECTION = 'paymentProofLedger';
export const TRANSACTIONS_COLLECTION = 'transactions';
export const EVENTS_COLLECTION = 'events';

export type RetentionKeepReason =
    | 'odd_type' | 'active' | 'blocked' | 'limited' | 'fake' | 'grace' | 'paid' | 'service' | 'owed'
    | 'payment_proof' | 'transaction' | 'proof_ledger' | 'owed_event' | 'payment_event' | 'changed';

/**
 * Marker fields (main agent's measured rule, 2026-12-25). Each keeps the person when it holds anything but 0 / null /
 * missing on ANY persona row, so a string or negative value is kept too (Mongo `$in: [0, null]` is the removable side).
 * paidCount is a "said they paid" signal, not money (design invariant 2); it still keeps the person.
 */
const PAY_NUMBERS = ['payAmount', 'highestPayAmount', 'lifetimePaid', 'lifetimeCredits', 'cyclePaid', 'paidCount'] as const;
const SERVICE_NUMBERS = ['fullShow', 'callTime', 'demoCompletions', 'showCompletions', 'cycleVideoBase'] as const;
/** Kept when not null / missing. */
const PAY_DATES = ['firstPaidAt', 'lastPaidAt'] as const;
/** Kept when the array has a first element. */
const PAY_ARRAYS = ['creditKeys'] as const;
const SERVICE_ARRAYS = ['videos'] as const;
const FAKE_ARRAYS = ['fakePaymentHistory', 'fakePaymentProofIds'] as const;
/** Kept when anything but false / null / missing. */
const SERVICE_FLAGS = ['secondShow', 'demoGiven'] as const;

/** Every field the decision reads (projection of the check reads; arrays sliced to one element). */
export const DECISION_PROJECTION: Record<string, unknown> = {
    ...Object.fromEntries(
        ['_id', 'chatId', 'profile', 'lastMsgTimeStamp', 'canReply', 'limitTime', 'fakePaymentAt', 'fakePaymentPrev',
            'graceFlag', 'showsPaidTo', 'callProgress', 'updatedAt',
            ...PAY_NUMBERS, ...SERVICE_NUMBERS, ...PAY_DATES, ...SERVICE_FLAGS].map((f) => [f, 1]),
    ),
    ...Object.fromEntries([...PAY_ARRAYS, ...SERVICE_ARRAYS, ...FAKE_ARRAYS].map((f) => [f, { $slice: 1 }])),
};

const NUMERIC_TYPES = ['double', 'int', 'long'];
const zeroOrNull = (f: string) => ({ [f]: { $in: [0, null] } });
const nullish = (f: string) => ({ [f]: null });
const noFirst = (f: string) => ({ [`${f}.0`]: { $exists: false } });
const falseOrNull = (f: string) => ({ [f]: { $in: [false, null] } });

/** The idle cutoff of a run at `now`. */
export function idleCutoff(now: number): number {
    return now - RETENTION_IDLE_MS;
}

/**
 * Mongo filter of ONE removable row at `now` (no cross-persona or cross-store check). Used to scan candidates and again
 * on every delete. A missing or odd-typed chatId, profile or lastMsgTimeStamp never matches. A fresh object per call.
 */
export function removableRowFilter(now: number): Record<string, unknown> {
    return {
        chatId: { $type: 'string', $ne: '' },
        profile: { $type: 'string', $ne: '' },
        lastMsgTimeStamp: { $type: NUMERIC_TYPES, $gt: 0, $lt: idleCutoff(now) },
        canReply: 1,
        graceFlag: { $ne: true },
        $and: [
            ...[...PAY_NUMBERS, ...SERVICE_NUMBERS, 'showsPaidTo'].map(zeroOrNull),
            ...[...PAY_DATES, 'fakePaymentAt', 'fakePaymentPrev'].map(nullish),
            ...[...PAY_ARRAYS, ...SERVICE_ARRAYS, ...FAKE_ARRAYS].map(noFirst),
            ...SERVICE_FLAGS.map(falseOrNull),
            { $or: [{ callProgress: null }, { callProgress: {} }] },
            { $or: [{ limitTime: null }, { limitTime: { $type: NUMERIC_TYPES, $lte: now } }] },
        ],
    };
}

const BSON_NUMBERS = new Set(['Int32', 'Double', 'Long']);

/** A row as canonical EJSON (types and field order kept): equal strings = the same stored document. */
function canonical(doc: Record<string, unknown>): string {
    return mongoose.mongo.BSON.EJSON.stringify(doc, { relaxed: false });
}

/** A JS number for an Int32 / Double / Long wrapper (rows read with promoteValues: false); anything else unchanged. */
export function plainValue(v: unknown): unknown {
    const t = (v as { _bsontype?: string } | null)?._bsontype;
    if (t && BSON_NUMBERS.has(t)) {
        const n = v as { toNumber?: () => number; valueOf: () => unknown };
        return typeof n.toNumber === 'function' ? n.toNumber() : Number(n.valueOf());
    }
    return v;
}

const zeroOrNullJs = (v: unknown) => v === undefined || v === null || v === 0;
const nullishJs = (v: unknown) => v === undefined || v === null;
/** Stricter than `f.0 $exists: false`: anything but a missing / null value or an empty array is kept. */
const noFirstJs = (v: unknown) => nullishJs(v) || (Array.isArray(v) && v.length === 0);
const falseOrNullJs = (v: unknown) => nullishJs(v) || v === false;
const emptyObjectJs = (v: unknown) => nullishJs(v)
    || (typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype && Object.keys(v as object).length === 0);

/**
 * Row-only reasons (owner 2026-12-25: idle is judged per row): odd-typed identity or lastMsgTimeStamp, or active within
 * 30 days. Such a row is kept, but it does not keep the person's other rows.
 */
export function rowIdleReason(raw: Record<string, unknown>, now: number): 'odd_type' | 'active' | null {
    const row = (f: string) => plainValue(raw[f]);
    const chatId = row('chatId');
    const profile = row('profile');
    const ts = row('lastMsgTimeStamp');
    if (typeof chatId !== 'string' || !chatId || typeof profile !== 'string' || !profile) return 'odd_type';
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return 'odd_type';
    if (ts >= idleCutoff(now)) return 'active';
    return null;
}

/** Why this one row must be kept at `now`, or null when it is removable on its own. Mirrors removableRowFilter. */
export function rowKeepReason(raw: Record<string, unknown>, now: number): RetentionKeepReason | null {
    return rowIdleReason(raw, now) ?? personMarker(raw, now);
}

/**
 * Person-wide markers: one on ANY persona row (active or idle, any type of lastMsgTimeStamp) keeps EVERY row of that
 * chatId. Payment, service, owed, blocked, limitTime in the future, fake, grace.
 */
export function personMarker(raw: Record<string, unknown>, now: number): RetentionKeepReason | null {
    const row = (f: string) => plainValue(raw[f]);
    if (row('canReply') !== 1) return 'blocked';
    const limit = row('limitTime');
    if (!(nullishJs(limit) || (typeof limit === 'number' && limit <= now))) return 'limited';
    if (!nullishJs(row('fakePaymentAt')) || !nullishJs(row('fakePaymentPrev')) || !FAKE_ARRAYS.every((f) => noFirstJs(row(f)))) return 'fake';
    if (row('graceFlag') === true) return 'grace';
    if (!PAY_NUMBERS.every((f) => zeroOrNullJs(row(f)))) return 'paid';
    if (!PAY_DATES.every((f) => nullishJs(row(f))) || !PAY_ARRAYS.every((f) => noFirstJs(row(f)))) return 'paid';
    if (!zeroOrNullJs(row('showsPaidTo'))) return 'owed';
    if (!SERVICE_NUMBERS.every((f) => zeroOrNullJs(row(f)))) return 'service';
    if (!SERVICE_ARRAYS.every((f) => noFirstJs(row(f))) || !SERVICE_FLAGS.every((f) => falseOrNullJs(row(f)))) return 'service';
    if (!emptyObjectJs(row('callProgress'))) return 'service';
    return null;
}

export interface RetentionSummary {
    /** Candidate rows read by the scan (rows matching removableRowFilter). */
    scanned: number;
    /** Chats decided while choosing. */
    chats: number;
    /** Chats kept, by the first reason found (cross-persona: the reason of the row that blocks). */
    kept: Partial<Record<RetentionKeepReason, number>>;
    /** Rows written to the archive. */
    archived: number;
    deleted: number;
    /** Archived rows not deleted: the recheck or the delete predicate kept them (a write in between). */
    raceKept: number;
    /** Rows of removed people kept on their own: active within 30 days (or odd-typed) on that persona. */
    rowsKept: number;
    capReached: boolean;
    /** First archive file name of the run (no path, no personal data), null when nothing was archived. */
    file: string | null;
    /** Archive files written (one per part; each named and checksummed in its archive_open line). */
    files: number;
    /** sha256 of the first file. */
    sha256: string | null;
    /** Compressed bytes of all files. */
    archiveBytes: number;
    ms: number;
    error?: string;
}

interface ChatCheck {
    /** A person-wide reason: every row of the chatId is kept. */
    keep: RetentionKeepReason | null;
    /** Removable row ids as strings (idle 30+ days, typed); empty when `keep`. */
    ids: string[];
    /** The same rows' _id values as stored (queries). */
    raw: unknown[];
    /** Rows kept on their own (active or odd-typed) while the person has no marker. */
    rowKept: number;
}

type AnyCollection = {
    find(filter: Record<string, unknown>, options?: Record<string, unknown>): any;
    bulkWrite?(ops: unknown[], options?: Record<string, unknown>): Promise<{ deletedCount?: number }>;
};

export function formatRetentionSummary(s: RetentionSummary): string {
    const kept = Object.entries(s.kept).map(([k, n]) => `kept_${k}=${n}`).join(' ');
    return `userdata-retention kind=summary scanned=${s.scanned} chats=${s.chats}${kept ? ` ${kept}` : ''} archived=${s.archived} `
        + `deleted=${s.deleted} race_kept=${s.raceKept} rows_kept_active=${s.rowsKept} cap_reached=${s.capReached} file=${s.file ?? '-'} files=${s.files} `
        + `bytes=${s.archiveBytes} sha256=${s.sha256 ? s.sha256.slice(0, 16) : '-'} ms=${s.ms}${s.error ? ` error=${s.error}` : ''}`;
}

/** Chosen chats split into parts of at most RETENTION_ARCHIVE_ROWS rows (whole chats; a part may hold fewer). */
function archiveParts(chosen: Map<string, ChatCheck>): Map<string, ChatCheck>[] {
    const parts: Map<string, ChatCheck>[] = [];
    let current = new Map<string, ChatCheck>();
    let rows = 0;
    for (const [chatId, c] of chosen) {
        if (current.size && rows + c.ids.length > RETENTION_ARCHIVE_ROWS) {
            parts.push(current);
            current = new Map();
            rows = 0;
        }
        current.set(chatId, c);
        rows += c.ids.length;
    }
    if (current.size) parts.push(current);
    return parts;
}

@Injectable()
export class UserDataRetentionService {
    private readonly logger = new Logger(UserDataRetentionService.name);
    /** Overridable by tests only (no env flag). */
    archiveDir = RETENTION_ARCHIVE_DIR;
    space: FreeSpaceCheck = statfsFreeSpace;

    constructor(
        @InjectModel(UserData.name) private readonly userDataModel: Model<UserDataDocument>,
        private readonly pg: AnalyticsPgReader,
    ) { }

    protected pause(ms: number): Promise<void> {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    private get users(): AnyCollection {
        return this.userDataModel.collection as unknown as AnyCollection;
    }

    private other(name: string): AnyCollection {
        return this.userDataModel.db.collection(name) as unknown as AnyCollection;
    }

    /** One run. Throws on any failure after logging the summary line; deletes no row before its part's archive is verified. */
    async run(now: number = Date.now()): Promise<RetentionSummary> {
        const started = Date.now();
        const s: RetentionSummary = {
            scanned: 0, chats: 0, kept: {}, archived: 0, deleted: 0, raceKept: 0, rowsKept: 0, capReached: false,
            file: null, files: 0, sha256: null, archiveBytes: 0, ms: 0,
        };
        try {
            await this.preflight();
            const chosen = await this.choose(now, s);
            if (chosen.size === 0) return s;
            const parts = archiveParts(chosen);
            for (let p = 0; p < parts.length; p++) {
                if (p > 0) await this.pause(RETENTION_BATCH_PAUSE_MS);
                const archived = await this.archive(parts[p], now, s, p + 1);
                await this.deleteBatches(archived, now, s);
            }
            return s;
        } catch (error) {
            s.error = String((error as Error)?.message ?? error).replace(/\d{6,}/g, (r) => `****${r.slice(-4)}`).slice(0, 200);
            throw error;
        } finally {
            s.ms = Date.now() - started;
            const line = formatRetentionSummary(s);
            if (s.error) this.logger.error(line); else this.logger.log(line);
        }
    }

    /**
     * Backstops must be real before anything is chosen: an empty payment_event or a missing payment collection would
     * read as "no payments" and remove payers. Throws (the run alerts) when payment_event has no row or when
     * transactions, paymentProofs or paymentProofLedger does not exist. `events` is not required: an empty or missing
     * events queue is normal (no owed-show reminder pending), so it never stops the run.
     */
    async preflight(): Promise<void> {
        const infos: { name: string }[] = await (this.userDataModel.db as any).db
            .listCollections({}, { nameOnly: true })
            .toArray();
        const names = new Set(infos.map((c) => c.name));
        const missing = [TRANSACTIONS_COLLECTION, PAYMENT_PROOF_COLLECTION, PAYMENT_PROOF_LEDGER_COLLECTION].filter((n) => !names.has(n));
        if (missing.length) throw new Error(`backstop collection missing: ${missing.join(',')}`);
        let pgError: AnalyticsPgError | undefined;
        const rows = await this.pg.query<{ has_rows: boolean }>(
            'SELECT EXISTS (SELECT 1 FROM payment_event) AS has_rows',
            [],
            (e) => { pgError = e; },
        );
        if (!rows) throw new Error(`payment_event unreadable (${pgError?.kind ?? 'unknown'}${pgError?.code ? ` ${pgError.code}` : ''})`);
        if (rows[0]?.has_rows !== true) throw new Error('payment_event is empty');
    }

    private bump(s: RetentionSummary, reason: RetentionKeepReason): void {
        s.kept[reason] = (s.kept[reason] ?? 0) + 1;
    }

    /** Scan candidates and keep the chats that pass every check, up to the nightly cap (whole chats). */
    private async choose(now: number, s: RetentionSummary): Promise<Map<string, ChatCheck>> {
        const chosen = new Map<string, ChatCheck>();
        let rows = 0;
        const seen = new Set<string>();
        let pending: string[] = [];
        const decide = async (): Promise<boolean> => {
            const checks = await this.checkChats(pending, now);
            pending = [];
            for (const [chatId, c] of checks) {
                s.chats++;
                if (c.keep) { this.bump(s, c.keep); continue; }
                if (rows + c.ids.length > RETENTION_NIGHTLY_CAP) { s.capReached = true; return false; }
                chosen.set(chatId, c);
                rows += c.ids.length;
                s.rowsKept += c.rowKept;
            }
            if (rows >= RETENTION_NIGHTLY_CAP) { s.capReached = true; return false; }
            return true;
        };
        const cursor = this.users.find(removableRowFilter(now), {
            projection: { _id: 0, chatId: 1 },
            batchSize: 500,
            readPreference: 'secondaryPreferred',
        });
        let go = true;
        try {
            for await (const row of cursor) {
                s.scanned++;
                const chatId = (row as { chatId?: unknown }).chatId;
                if (typeof chatId !== 'string' || seen.has(chatId)) continue;
                seen.add(chatId);
                pending.push(chatId);
                if (pending.length >= RETENTION_CHECK_CHATS) {
                    go = await decide();
                    if (!go) break;
                    await this.pause(RETENTION_BATCH_PAUSE_MS);
                }
            }
        } finally {
            await cursor.close?.();
        }
        if (go && pending.length) await decide();
        return chosen;
    }

    /**
     * Every check for these chats, read from the primary. Map chatId -> keep reason (null = removable) and the row ids.
     * A chat with no rows left is omitted. Throws when any store cannot be read.
     */
    async checkChats(chatIds: string[], now: number): Promise<Map<string, ChatCheck>> {
        const out = new Map<string, ChatCheck>();
        if (chatIds.length === 0) return out;
        const rows: Record<string, unknown>[] = await this.users
            .find({ chatId: { $in: chatIds } }, { projection: DECISION_PROJECTION })
            .toArray();
        for (const row of rows) {
            const chatId = row.chatId as string;
            const c = out.get(chatId) ?? { keep: null, ids: [], raw: [], rowKept: 0 };
            c.keep = c.keep ?? personMarker(row, now);
            if (rowIdleReason(row, now)) c.rowKept++;
            else { c.ids.push(String(row._id)); c.raw.push(row._id); }
            out.set(chatId, c);
        }
        for (const c of out.values()) {
            if (!c.keep && c.ids.length === 0) c.keep = 'active';
            if (c.keep) { c.ids = []; c.raw = []; }
        }
        const open = [...out].filter(([, c]) => !c.keep).map(([id]) => id);
        if (open.length === 0) return out;

        const projection = { _id: 0, chatId: 1 };
        const [proofs, transactions, ledger, owedEvents] = await Promise.all([
            // ANY paymentProofs row keeps the person, whatever its outcome (served, credited, not ours, fake...).
            this.other(PAYMENT_PROOF_COLLECTION).find({ chatId: { $in: open } }, { projection }).toArray(),
            this.other(TRANSACTIONS_COLLECTION).find({ chatId: { $in: open } }, { projection }).toArray(),
            this.other(PAYMENT_PROOF_LEDGER_COLLECTION).find({ chatId: { $in: open } }, { projection }).toArray(),
            // tg-platform tg-events owedReminderKey(clientId) = `${clientId}::owed`: an owed-show reminder for this chat.
            this.other(EVENTS_COLLECTION).find({ chatId: { $in: open }, clientId: { $regex: /::owed$/ } }, { projection }).toArray(),
        ]);
        let pgError: AnalyticsPgError | undefined;
        const events = await this.pg.query<{ chat_id: string }>(
            'SELECT DISTINCT chat_id FROM payment_event WHERE chat_id = ANY($1::text[])',
            [open],
            (e) => { pgError = e; },
        );
        if (!events) throw new Error(`payment_event unreadable (${pgError?.kind ?? 'unknown'}${pgError?.code ? ` ${pgError.code}` : ''})`);

        const mark = (list: { chatId?: unknown; chat_id?: unknown }[], reason: RetentionKeepReason) => {
            for (const r of list) {
                const c = out.get(String(r.chatId ?? r.chat_id));
                if (c && !c.keep) { c.keep = reason; c.ids = []; c.raw = []; }
            }
        };
        mark(proofs, 'payment_proof');
        mark(transactions, 'transaction');
        mark(ledger, 'proof_ledger');
        mark(owedEvents, 'owed_event');
        mark(events, 'payment_event');
        return out;
    }

    /** Read one part's full rows (BSON types kept), drop chats that changed, write + verify the part's archive file. */
    private async archive(chosen: Map<string, ChatCheck>, now: number, s: RetentionSummary, part: number): Promise<Map<string, Record<string, unknown>[]>> {
        const byId = new Map<string, Record<string, unknown>>();
        const rawIds = [...chosen.values()].flatMap((c) => c.raw);
        for (let i = 0; i < rawIds.length; i += 500) {
            if (i > 0) await this.pause(RETENTION_BATCH_PAUSE_MS);
            const docs: Record<string, unknown>[] = await this.users
                .find({ _id: { $in: rawIds.slice(i, i + 500) } }, { promoteValues: false })
                .toArray();
            for (const d of docs) byId.set(String(d._id), d);
        }
        const archived = new Map<string, Record<string, unknown>[]>();
        for (const [chatId, c] of chosen) {
            const found = c.ids.map((id) => byId.get(id)).filter((d) => d && plainValue(d.chatId) === chatId);
            if (found.some((d) => personMarker(d, now) !== null)) { this.bump(s, 'changed'); continue; }
            // A row that became active (or vanished) since the check is left alone; the person's other idle rows go on.
            const docs = found.filter((d) => rowIdleReason(d, now) === null);
            s.rowsKept += c.ids.length - docs.length;
            if (docs.length) archived.set(chatId, docs);
        }
        const all = [...archived.values()].flat();
        if (all.length === 0) return archived;
        const result = await writeVerifiedArchive(this.archiveDir, all, now, RETENTION_MIN_FREE_BYTES, this.space,
            (file, sha256) => this.logger.log(`userdata-retention kind=archive_open file=${path.basename(file)} sha256=${sha256.slice(0, 16)}`),
            part);
        s.archived += result.count;
        s.files++;
        s.file ??= path.basename(result.file);
        s.sha256 ??= result.sha256;
        s.archiveBytes += result.bytes;
        return archived;
    }

    /** Delete archived chats in small batches; each batch rechecks every condition first. */
    private async deleteBatches(archived: Map<string, Record<string, unknown>[]>, now: number, s: RetentionSummary): Promise<void> {
        const batches: string[][] = [];
        let current: string[] = [];
        let size = 0;
        for (const [chatId, docs] of archived) {
            if (current.length && size + docs.length > RETENTION_BATCH_ROWS) {
                batches.push(current);
                current = [];
                size = 0;
            }
            current.push(chatId);
            size += docs.length;
        }
        if (current.length) batches.push(current);

        for (let b = 0; b < batches.length; b++) {
            if (b > 0) await this.pause(RETENTION_BATCH_PAUSE_MS);
            const chats = batches[b];
            const recheck = await this.checkChats(chats, now);
            // Full rows as they are now: a row that differs in ANY field from its archived copy is kept (tg-aut writes do
            // not set updatedAt, so a write that leaves lastMsgTimeStamp unchanged is only visible here).
            const current = new Map<string, string>();
            const batchIds = chats.flatMap((chatId) => archived.get(chatId)!.map((d) => d._id));
            const liveDocs: Record<string, unknown>[] = await this.users
                .find({ _id: { $in: batchIds } }, { promoteValues: false })
                .toArray();
            for (const d of liveDocs) current.set(String(d._id), canonical(d));
            const ops: unknown[] = [];
            for (const chatId of chats) {
                const docs = archived.get(chatId)!;
                const c = recheck.get(chatId);
                if (!c || c.keep) { s.raceKept += docs.length; continue; }
                // Only rows that are still removable on their own; the person has no marker on any row.
                const still = docs.filter((d) => c.ids.includes(String(d._id)) && current.get(String(d._id)) === canonical(d));
                s.raceKept += docs.length - still.length;
                for (const d of still) {
                    ops.push({
                        deleteOne: {
                            filter: {
                                $and: [
                                    removableRowFilter(now),
                                    {
                                        _id: d._id,
                                        chatId,
                                        lastMsgTimeStamp: d.lastMsgTimeStamp,
                                        updatedAt: d.updatedAt === undefined ? { $exists: false } : d.updatedAt,
                                    },
                                ],
                            },
                        },
                    });
                }
            }
            if (ops.length === 0) continue;
            const res = await this.users.bulkWrite!(ops, { ordered: false });
            const deleted = Number(res?.deletedCount ?? 0);
            s.deleted += deleted;
            s.raceKept += ops.length - deleted;
        }
    }
}
