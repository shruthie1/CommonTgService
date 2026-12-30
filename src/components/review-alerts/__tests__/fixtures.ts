import { createECDH, randomBytes } from 'crypto';
import { DEFAULT_REVIEW_OPTIONS, ReviewItem, buildReviewModel, classify } from '../../payment-proofs/payment-proofs.classify';
import { ChatUser, buildViews } from '../../payment-proofs/payment-proofs.views';
import { PaymentProofRow } from '../../payment-proofs/schemas/payment-proof.schema';
import type { AlertSnapshot } from '../../payment-proofs/payment-proofs.service';

/** Fixed clock: 2026-12-26 15:30 IST. Tests never read today's date. */
export const NOW = Date.parse('2026-12-26T10:00:00.000Z');
export const MIN = 60_000;

let seq = 0;
export interface RowSpec {
    chatId?: string;
    clientId?: string;
    /** Minutes before NOW. */
    ago: number;
    amount?: number;
    outcome?: string;
    reasons?: string[];
    payee?: string;
    fakeScore?: number | null;
    fakeSignals?: string[];
    utr?: string | null;
    sha?: string;
    review?: PaymentProofRow['review'];
    ask?: PaymentProofRow['ask'];
    profile?: string;
    /** Credited by hand this many minutes before NOW (handCredit 'done'; tg-aut's verdict stays a hold). */
    handCreditAgo?: number;
    uncredited?: PaymentProofRow['uncredited'];
}

export function row(o: RowSpec, now = NOW): PaymentProofRow {
    const id = ++seq;
    const credited = o.outcome === 'credited';
    return {
        _id: `p${String(id).padStart(6, '0')}`,
        chatId: o.chatId ?? '5550001',
        profile: o.profile ?? 'ramya',
        clientId: o.clientId ?? 'ramya1',
        telegramMsgId: id,
        createdAt: new Date(now - o.ago * MIN),
        amount: o.amount ?? 350,
        ...(credited ? { creditAmount: o.amount ?? 350, servedAt: new Date(now - o.ago * MIN) } : {}),
        ...(o.utr === null ? {} : { utr: o.utr ?? `T${String(100000000 + id)}` }),
        imageSha256: o.sha ?? `sha-${id}`,
        verdict: {
            outcome: o.outcome ?? 'other', reasons: o.reasons ?? [], payee: o.payee ?? 'ours',
            fakeScore: o.fakeScore === undefined ? null : o.fakeScore, ...(o.fakeSignals ? { fakeSignals: o.fakeSignals } : {}),
        },
        ...(o.review ? { review: o.review } : {}),
        ...(o.ask ? { ask: o.ask } : {}),
        ...(o.handCreditAgo === undefined ? {} : {
            creditAmount: o.amount ?? 350, servedAt: new Date(now - o.handCreditAgo * MIN),
            handCredit: { state: 'done' as const, at: new Date(now - o.handCreditAgo * MIN), by: 'tg-chats', amount: o.amount ?? 350 },
        }),
        ...(o.uncredited ? { uncredited: o.uncredited } : {}),
    };
}

/** The snapshot PaymentProofsService.alertSnapshot builds, from rows and userData rows (same classify/model/views). */
export function snapshotOf(rows: PaymentProofRow[], users: ChatUser[] = [], now = NOW, marked: Set<string> = new Set()): AlertSnapshot {
    const items: ReviewItem[] = rows.map((r) => ({ row: r, c: classify(r) }));
    const umap = new Map<string, ChatUser[]>();
    for (const u of users) umap.set(u.chatId, [...(umap.get(u.chatId) ?? []), u]);
    const isMarked = (id: string) => marked.has(id) || (umap.get(id) ?? []).some((u) => !!u.fakePaymentAt);
    buildReviewModel(items, isMarked, DEFAULT_REVIEW_OPTIONS);
    const views = buildViews(items, umap, DEFAULT_REVIEW_OPTIONS, now);
    return { loadedAt: now, items, users: umap, marked, check: views.check };
}

const b64u = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
/** A browser-shaped push subscription (valid P-256 key, 16-byte auth, allowed FCM host). */
export function pushSubscription(name = 'a') {
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    return { endpoint: `https://fcm.googleapis.com/fcm/send/${name}-${randomBytes(4).toString('hex')}`, keys: { p256dh: b64u(ecdh.getPublicKey()), auth: b64u(randomBytes(16)) } };
}
