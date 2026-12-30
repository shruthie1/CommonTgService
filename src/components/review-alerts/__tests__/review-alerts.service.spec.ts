jest.mock('../../../utils', () => ({
    ...jest.requireActual('../../../utils'),
    getBotsServiceInstance: () => ({ sendMessageByCategory: jest.fn() }),
}));

import { BadRequestException, ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Request } from 'express';
import { AuthGuard } from '../../../guards/auth.guard';
import { PaymentProofRow } from '../../payment-proofs/schemas/payment-proof.schema';
import { ChatUser } from '../../payment-proofs/payment-proofs.views';
import type { CallStamps } from '../../payment-proofs/payment-proofs.service';
import { MAX_SEND_ATTEMPTS, REVIEW_ALERTS_LEASE_ID, REVIEW_ALERTS_LEASE_MS, ReviewAlertsService, STALE_CLAIM_MS } from '../review-alerts.service';
import { FakeCollection, FakeDb } from './fake-collection';
import { MIN, NOW, RowSpec, pushSubscription, row, snapshotOf } from './fixtures';

type SendResult = { ok: boolean; status?: number; gone?: boolean };

/** One shared "database" and any number of service instances (processes) on it. */
function world() {
    const db = new FakeDb();
    const subs = new FakeCollection(['endpoint']);
    const alerts = new FakeCollection();
    const proofRows = new FakeCollection();
    const rows: PaymentProofRow[] = [];
    let users: ChatUser[] = [];
    const sent: { endpoint: string; payload: any; options: any }[] = [];
    /** endpoint -> result; default ok. */
    const results = new Map<string, SendResult | (() => SendResult)>();
    const webPush = {
        getVapidPublicKey: jest.fn(async () => 'PUBKEY'),
        getVapidConfig: jest.fn(async () => ({ publicKey: 'PUBKEY', privateKey: 'PRIV', subject: 'mailto:x@y' })),
        sendOne: jest.fn(async (sub: any, payload: any, _vapid: any, options: any) => {
            const r = results.get(sub.endpoint);
            const res = typeof r === 'function' ? r() : r ?? { ok: true, status: 201 };
            if (res.ok) sent.push({ endpoint: sub.endpoint, payload, options });
            return res;
        }),
    };
    const snapshots = { calls: 0 };
    /** userData call stamps by chatId:profile (PaymentProofsService.callStamps). */
    const calls = new Map<string, CallStamps>();
    const proofs = {
        alertSnapshot: jest.fn(async (now: number) => { snapshots.calls += 1; return snapshotOf(rows, users, now); }),
        callStamps: jest.fn(async (keys: { chatId: string; profile: string }[]) =>
            new Map(keys.flatMap((k) => { const v = calls.get(`${k.chatId}:${k.profile}`); return v ? [[`${k.chatId}:${k.profile}`, v] as const] : []; }))),
    };
    const model = (col: FakeCollection) => ({ collection: col, db });
    const makeLive = () => new ReviewAlertsService(model(subs) as any, model(alerts) as any, model(proofRows) as any, webPush as any, proofs as any);
    /** Both lanes on, to test the job itself. makeLive() is what runs in production. */
    const make = () => Object.assign(makeLive(), { lanes: ['credit', 'block'] });
    const add = (spec: RowSpec, now = NOW) => {
        const r = row(spec, now);
        rows.push(r);
        proofRows.docs.push({ _id: r._id, createdAt: r.createdAt, ...(r.handCredit ? { handCredit: r.handCredit } : {}) });
        return r;
    };
    /** Credit an existing screenshot by hand at `at` (what CMS payment-uncredit credit() leaves on the proof). */
    const handCredit = (r: PaymentProofRow, at: number) => {
        const h = { state: 'done' as const, at: new Date(at), by: 'tg-chats', amount: r.amount };
        Object.assign(r, { creditAmount: r.amount, servedAt: new Date(at), handCredit: h });
        Object.assign(proofRows.docs.find((d) => d._id === r._id)!, { handCredit: h });
    };
    const subscribe = async (svc: ReviewAlertsService, name = 'a') => {
        const s = pushSubscription(name);
        await svc.subscribe(s, NOW);
        return s;
    };
    return {
        db, subs, alerts, proofRows, rows, sent, results, webPush, proofs, snapshots, calls, make, makeLive, add, handCredit, subscribe,
        setUsers: (u: ChatUser[]) => { users = u; },
        runs: () => db.collection('controlPlaneJobRuns'),
    };
}

describe('ReviewAlertsService: minute job', () => {
    it('logs carry only the last 4 digits of the chat id, sent or failed', async () => {
        for (const ok of [true, false]) {
            const w = world();
            const svc = w.makeLive();
            const phone = await w.subscribe(svc);
            if (!ok) w.results.set(phone.endpoint, { ok: false, status: 500 });
            const lines: string[] = [];
            for (const m of ['log', 'warn', 'error'] as const) jest.spyOn((svc as any).logger, m).mockImplementation((x: any) => { lines.push(String(x)); });
            w.add({ chatId: '5550001234', ago: 1, outcome: 'credited', amount: 500, reasons: ['EDITED_PICTURE'] });
            await svc.runOnce(NOW);
            expect(lines.join('\n')).toContain('chat=****1234');
            expect(lines.join('\n')).not.toContain('5550001234');
        }
    });

    it('with no subscription: one read and nothing else (no lease, no window, no push)', async () => {
        const w = world();
        w.add({ ago: 15 });
        const svc = w.make();
        expect(await svc.runOnce(NOW)).toEqual({ skipped: 'no_subscription' });
        expect(w.subs.calls).toEqual(['findOne']);
        expect(w.runs().calls).toEqual([]);
        expect(w.proofRows.calls).toEqual([]);
        expect(w.alerts.calls).toEqual([]);
        expect(w.proofs.alertSnapshot).not.toHaveBeenCalled();
        expect(w.webPush.sendOne).not.toHaveBeenCalled();
    });

    it('sends a Credit it? push to every phone, high urgency, 1 hour TTL, and records the claim', async () => {
        const w = world();
        const svc = w.make();
        const a = await w.subscribe(svc, 'a');
        const b = await w.subscribe(svc, 'b');
        w.add({ chatId: '777', ago: 15, amount: 350, reasons: ['NO_UTR_VELOCITY'], outcome: 'old_time' });
        const res = await svc.runOnce(NOW);
        expect(res).toEqual(expect.objectContaining({ picked: 1, claimed: 1, sent: 1, failed: 0 }));
        expect(w.sent.map((s) => s.endpoint).sort()).toEqual([a.endpoint, b.endpoint].sort());
        expect(w.sent[0].payload).toEqual({
            type: 'review-alert', lane: 'credit', title: 'Credit it? ₹350', body: '₹350 not credited · ramya1 · No UTR',
            url: '/review?tab=all&result=not_credited&chat=777', tag: 'review:credit:777',
        });
        expect(w.sent[0].options).toEqual({ ttlSeconds: 3600, urgency: 'high' });
        expect(w.alerts.docs).toEqual([expect.objectContaining({
            _id: '777:credit:2026-12-26', state: 'sent', sentTo: 2, amount: 350, reasons: ['NO_UTR_VELOCITY'], answer: null, createdAt: new Date(NOW),
        })]);
        // The lease is released for the next minute.
        expect(w.runs().docs[0]).toEqual(expect.objectContaining({ _id: REVIEW_ALERTS_LEASE_ID, leaseExpiresAt: new Date(0) }));
    });

    it('sends a Block it? push for a credited chat with a real fake sign', async () => {
        const w = world();
        const svc = w.make();
        await w.subscribe(svc);
        w.add({ chatId: '888', ago: 2, outcome: 'credited', amount: 150, reasons: ['EDITED_PICTURE'] });
        await svc.runOnce(NOW);
        expect(w.sent).toHaveLength(1);
        expect(w.sent[0].payload).toEqual(expect.objectContaining({ lane: 'block', title: 'Block it? ₹150', url: '/review/check/888', tag: 'review:block:888' }));
    });

    it('double send: the next minutes send nothing again, and do not reread the window with nothing new', async () => {
        const w = world();
        const svc = w.make();
        await w.subscribe(svc);
        w.add({ chatId: '777', ago: 15 });
        await svc.runOnce(NOW);
        expect(w.sent).toHaveLength(1);
        expect(await svc.runOnce(NOW + MIN)).toEqual({ skipped: 'nothing_new' });
        expect(w.snapshots.calls).toBe(1);
        // A new screenshot in another chat (under ₹300: not due yet) makes the job look, but 777 is not sent again.
        w.add({ chatId: '999', ago: 0, amount: 100 }, NOW + 2 * MIN);
        const res = await svc.runOnce(NOW + 2 * MIN);
        expect(res).toEqual(expect.objectContaining({ picked: 1, claimed: 0, sent: 0 }));
        expect(w.sent).toHaveLength(1);
        // A process restart (new instance, same db) still does not send it again.
        expect(await w.make().runOnce(NOW + 3 * MIN)).toEqual(expect.objectContaining({ claimed: 0, sent: 0 }));
        expect(w.sent).toHaveLength(1);
    });

    it('looks again when a credit becomes due with no new screenshot (the wait), then sends once', async () => {
        const w = world();
        const svc = w.make();
        await w.subscribe(svc);
        w.add({ chatId: '555', ago: 0, amount: 100 });
        expect(await svc.runOnce(NOW)).toEqual(expect.objectContaining({ picked: 0 }));
        expect(await svc.runOnce(NOW + 5 * MIN)).toEqual({ skipped: 'nothing_new' });
        expect(await svc.runOnce(NOW + 10 * MIN)).toEqual(expect.objectContaining({ picked: 1, sent: 1 }));
        expect(w.sent).toHaveLength(1);
    });

    it('a new screenshot the same day updates the alert only when the amount is higher', async () => {
        const w = world();
        const svc = w.make();
        await w.subscribe(svc);
        w.add({ chatId: '777', ago: 20, amount: 300 });
        await svc.runOnce(NOW);
        w.add({ chatId: '777', ago: 15, amount: 200 });
        await svc.runOnce(NOW + MIN);
        expect(w.sent).toHaveLength(1);
        w.add({ chatId: '777', ago: 10, amount: 450 });
        await svc.runOnce(NOW + 2 * MIN);
        expect(w.sent).toHaveLength(2);
        expect(w.sent[1].payload.title).toBe('Credit it? ₹450');
        expect(w.alerts.docs).toEqual([expect.objectContaining({ _id: '777:credit:2026-12-26', amount: 450, state: 'sent' })]);
    });

    it('no backlog on the first run: screenshots older than 1 hour are never sent', async () => {
        const w = world();
        const svc = w.make();
        await w.subscribe(svc);
        w.add({ chatId: 'old1', ago: 120, amount: 500 });
        w.add({ chatId: 'old2', ago: 61, outcome: 'credited', reasons: ['EDITED_PICTURE'] });
        w.add({ chatId: 'new1', ago: 30, amount: 500 });
        await svc.runOnce(NOW);
        expect(w.sent.map((s) => s.payload.tag)).toEqual(['review:credit:new1']);
        expect(w.alerts.docs.map((d) => d._id)).toEqual(['new1:credit:2026-12-26']);
    });

    it('two processes at once: one holds the lease, one push in total', async () => {
        const w = world();
        const p1 = w.make();
        const p2 = w.make();
        await w.subscribe(p1);
        w.add({ chatId: '777', ago: 15 });
        const [r1, r2] = await Promise.all([p1.runOnce(NOW), p2.runOnce(NOW)]);
        expect([r1, r2].filter((r) => r.skipped === 'lease_held')).toHaveLength(1);
        expect(w.sent).toHaveLength(1);
    });

    it('two processes past the lease (expired lease): the claim alone still allows one push', async () => {
        const w = world();
        const p1 = w.make();
        const p2 = w.make();
        await w.subscribe(p1);
        w.add({ chatId: '777', ago: 15 });
        w.add({ chatId: '778', ago: 15, amount: 600 });
        // Each run takes the lease, then runs; p2 starts after p1's lease would have expired (a slow p1).
        const first = p1.runOnce(NOW);
        const second = p2.runOnce(NOW + REVIEW_ALERTS_LEASE_MS + 1000);
        await Promise.all([first, second]);
        expect(w.sent.map((s) => s.payload.tag).sort()).toEqual(['review:credit:777', 'review:credit:778']);
        // The claim races directly: exactly one of two claimers wins the same chat:lane:day.
        const c = { key: 'X:credit:2026-12-26', lane: 'credit', chatId: 'X', day: '2026-12-26', clientId: 'c', proofId: 'p', amount: 50, reasons: [], why: '', at: NOW };
        const wins = await Promise.all([(p1 as any).claim(c, 't1', NOW), (p2 as any).claim(c, 't2', NOW)]);
        expect(wins.filter(Boolean)).toHaveLength(1);
    });

    it('dead subscription (404 / 410) is removed; the other phone still gets the alert', async () => {
        const w = world();
        const svc = w.make();
        const dead404 = await w.subscribe(svc, 'dead404');
        const dead410 = await w.subscribe(svc, 'dead410');
        const live = await w.subscribe(svc, 'live');
        w.results.set(dead404.endpoint, { ok: false, status: 404, gone: true });
        w.results.set(dead410.endpoint, { ok: false, status: 410, gone: true });
        w.add({ chatId: '777', ago: 15 });
        await svc.runOnce(NOW);
        expect(w.subs.docs.map((d) => d.endpoint)).toEqual([live.endpoint]);
        expect(w.sent.map((s) => s.endpoint)).toEqual([live.endpoint]);
        expect(w.alerts.docs[0]).toEqual(expect.objectContaining({ state: 'sent', sentTo: 1 }));
    });

    it('in production the credit lane is held: a missed credit sends nothing', async () => {
        const w = world();
        const svc = w.makeLive();
        await w.subscribe(svc);
        w.add({ chatId: '777', ago: 15 });
        await svc.runOnce(NOW);
        expect(w.sent).toEqual([]);
        expect(w.alerts.docs).toEqual([]);
        w.add({ chatId: '888', ago: 1, outcome: 'credited', amount: 150, reasons: ['EDITED_PICTURE'] });
        await svc.runOnce(NOW + MIN);
        expect(w.sent.map((s) => s.payload.lane)).toEqual(['block']);
    });

    it('phones are pushed at the same time: a slow phone does not hold up the others', async () => {
        const w = world();
        const svc = w.make();
        for (const n of ['a', 'b', 'c']) await w.subscribe(svc, n);
        let open = 0;
        let most = 0;
        w.webPush.sendOne.mockImplementation(async () => {
            most = Math.max(most, ++open);
            await new Promise((r) => setImmediate(r));
            open -= 1;
            return { ok: true, status: 201 };
        });
        w.add({ chatId: '777', ago: 15 });
        await svc.runOnce(NOW);
        expect(w.webPush.sendOne).toHaveBeenCalledTimes(3);
        expect(most).toBe(3);
        expect(w.alerts.docs[0]).toEqual(expect.objectContaining({ state: 'sent', sentTo: 3 }));
    });

    it('retry after failure: a send that fails on every phone is retried next minute and sent once', async () => {
        const w = world();
        const svc = w.make();
        const s = await w.subscribe(svc);
        w.results.set(s.endpoint, { ok: false, status: 500 });
        w.add({ chatId: '777', ago: 15 });
        expect(await svc.runOnce(NOW)).toEqual(expect.objectContaining({ claimed: 1, sent: 0, failed: 1 }));
        expect(w.alerts.docs[0]).toEqual(expect.objectContaining({ state: 'failed', attempts: 1 }));
        expect(w.subs.docs[0].consecutiveFailures).toBe(1);
        w.results.delete(s.endpoint);
        expect(await svc.runOnce(NOW + MIN)).toEqual(expect.objectContaining({ claimed: 1, sent: 1 }));
        expect(w.sent).toHaveLength(1);
        expect(w.alerts.docs[0]).toEqual(expect.objectContaining({ state: 'sent', attempts: 0 }));
        expect(await svc.runOnce(NOW + 2 * MIN)).toEqual({ skipped: 'nothing_new' });
        expect(w.sent).toHaveLength(1);
    });

    it(`retry stops after ${MAX_SEND_ATTEMPTS} failed sends`, async () => {
        const w = world();
        const svc = w.make();
        const s = await w.subscribe(svc);
        w.results.set(s.endpoint, { ok: false, status: 500 });
        w.add({ chatId: '777', ago: 15 });
        for (let i = 0; i < MAX_SEND_ATTEMPTS + 2; i++) await svc.runOnce(NOW + i * MIN);
        expect(w.webPush.sendOne).toHaveBeenCalledTimes(MAX_SEND_ATTEMPTS);
        expect(w.alerts.docs[0]).toEqual(expect.objectContaining({ state: 'failed', attempts: MAX_SEND_ATTEMPTS }));
    });

    it('a failed alert whose screenshot no longer qualifies (credited since) is dropped, not retried', async () => {
        const w = world();
        const svc = w.make();
        const s = await w.subscribe(svc);
        w.results.set(s.endpoint, { ok: false, status: 500 });
        w.add({ chatId: '777', ago: 15 });
        await svc.runOnce(NOW);
        w.results.delete(s.endpoint);
        w.add({ chatId: '777', ago: 0, outcome: 'credited', amount: 150 }, NOW + MIN);
        expect(await svc.runOnce(NOW + MIN)).toEqual(expect.objectContaining({ dropped: 1, claimed: 0 }));
        expect(w.alerts.docs[0].state).toBe('dropped');
        expect(w.sent).toHaveLength(0);
        expect(await svc.runOnce(NOW + 2 * MIN)).toEqual({ skipped: 'nothing_new' });
    });

    it('a claim left by a dead process is retried only after 5 min (no double send while it may still be sending)', async () => {
        const w = world();
        const svc = w.make();
        await w.subscribe(svc);
        const r = w.add({ chatId: '777', ago: 15 });
        w.alerts.docs.push({ _id: '777:credit:2026-12-26', chatId: '777', lane: 'credit', state: 'claimed', claimToken: 'dead', claimedAt: new Date(NOW), attempts: 0, amount: 350, createdAt: new Date(NOW) });
        expect(r).toBeTruthy();
        expect(await svc.runOnce(NOW + STALE_CLAIM_MS - 1000)).toEqual(expect.objectContaining({ claimed: 0 }));
        expect(w.sent).toHaveLength(0);
        expect(await svc.runOnce(NOW + STALE_CLAIM_MS + 1000)).toEqual(expect.objectContaining({ claimed: 1, sent: 1 }));
        expect(w.sent).toHaveLength(1);
    });

    it('more than 3 alerts in 10 min: 3 single pushes, the rest as one "N to review" push', async () => {
        const w = world();
        const svc = w.make();
        await w.subscribe(svc);
        for (const [i, amount] of [500, 400, 300, 200, 100].entries()) w.add({ chatId: `c${i}`, ago: 15, amount });
        const res = await svc.runOnce(NOW);
        expect(res).toEqual(expect.objectContaining({ claimed: 5, sent: 5, summary: 2 }));
        expect(w.sent.map((s) => s.payload.title)).toEqual(['Credit it? ₹500', 'Credit it? ₹400', 'Credit it? ₹300', '2 to review']);
        expect(w.alerts.docs.filter((d) => d.summary).map((d) => d._id).sort()).toEqual(['c3:credit:2026-12-26', 'c4:credit:2026-12-26']);
    });

    it('a chat marked fake gets no Credit it? push', async () => {
        const w = world();
        const svc = w.make();
        await w.subscribe(svc);
        w.add({ chatId: '777', ago: 15 });
        w.setUsers([{ chatId: '777', profile: 'ramya', fakePaymentAt: new Date(NOW - MIN), fakePaymentBy: 'op' }]);
        await svc.runOnce(NOW);
        expect(w.sent).toHaveLength(0);
    });
});

describe('ReviewAlertsService: routes', () => {
    it('key returns the VAPID public key', async () => {
        expect(await world().make().publicKey()).toEqual({ publicKey: 'PUBKEY' });
    });

    it('subscribe stores one row per endpoint (re-subscribe refreshes keys); bad subscriptions are refused', async () => {
        const w = world();
        const svc = w.make();
        const s = pushSubscription();
        expect(await svc.subscribe(s, NOW)).toEqual({ ok: true });
        const again = { endpoint: s.endpoint, keys: pushSubscription().keys };
        expect(await svc.subscribe(again, NOW + MIN)).toEqual({ ok: true });
        expect(w.subs.docs).toHaveLength(1);
        expect(w.subs.docs[0]).toEqual(expect.objectContaining({ endpoint: s.endpoint, keys: again.keys, createdAt: new Date(NOW), updatedAt: new Date(NOW + MIN) }));
        await expect(svc.subscribe({ endpoint: 'https://evil.example.com/x', keys: s.keys })).rejects.toBeInstanceOf(BadRequestException);
        await expect(svc.subscribe({ endpoint: s.endpoint, keys: { p256dh: 'x', auth: 'y' } })).rejects.toBeInstanceOf(BadRequestException);
        await expect(svc.subscribe({} as any)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('unsubscribe removes the endpoint', async () => {
        const w = world();
        const svc = w.make();
        const s = await w.subscribe(svc);
        expect(await svc.unsubscribe({ endpoint: s.endpoint })).toEqual({ ok: true });
        expect(w.subs.docs).toHaveLength(0);
        await expect(svc.unsubscribe({})).rejects.toBeInstanceOf(BadRequestException);
    });

    it('test sends one push to that subscription only; unknown endpoint is ok:false; a gone one is removed', async () => {
        const w = world();
        const svc = w.make();
        const a = await w.subscribe(svc, 'a');
        const b = await w.subscribe(svc, 'b');
        expect(await svc.test({ endpoint: a.endpoint })).toEqual({ ok: true });
        expect(w.sent.map((s) => s.endpoint)).toEqual([a.endpoint]);
        expect(w.sent[0].payload).toEqual(expect.objectContaining({ type: 'review-alert', lane: 'block', url: '/review' }));
        expect(await svc.test({ endpoint: 'https://fcm.googleapis.com/fcm/send/unknown' })).toEqual({ ok: false });
        w.results.set(b.endpoint, { ok: false, status: 410, gone: true });
        expect(await svc.test({ endpoint: b.endpoint })).toEqual({ ok: false });
        expect(w.subs.docs.map((d) => d.endpoint)).toEqual([a.endpoint]);
    });
});

describe('/review-alerts routes need the API key (global AuthGuard)', () => {
    const ctx = (req: Partial<Request>) => ({ switchToHttp: () => ({ getRequest: () => req }) }) as unknown as ExecutionContext;
    const req = (path: string, method: string, headers: Record<string, string> = {}): Partial<Request> => ({
        path, url: path, originalUrl: path, method, headers, query: {}, ip: '203.0.113.99', connection: {} as any,
    });
    const routes: [string, string][] = [
        ['GET', '/review-alerts/key'], ['POST', '/review-alerts/subscribe'], ['POST', '/review-alerts/unsubscribe'], ['POST', '/review-alerts/test'],
    ];

    it.each(routes)('%s %s is refused with only an allowed website origin', (method, path) => {
        const guard = new AuthGuard();
        expect(() => guard.canActivate(ctx(req(path, method, { origin: 'https://tgchats.netlify.app' })))).toThrow(UnauthorizedException);
        expect(() => guard.canActivate(ctx(req(path, method)))).toThrow(UnauthorizedException);
    });

    it.each(routes)('%s %s is allowed with the API key', (method, path) => {
        expect(new AuthGuard().canActivate(ctx(req(path, method, { 'x-api-key': 'santoor' })))).toBe(true);
    });
});

describe('ReviewAlertsService: paid alerts (owner 2026-12-30)', () => {
    const paidTitles = (w: ReturnType<typeof world>) => w.sent.filter((x) => x.payload.lane === 'paid').map((x) => x.payload.title);

    it('live lanes: five payments in one minute are five pushes, never a summary; the next run sends nothing again', async () => {
        const w = world();
        const svc = w.makeLive();
        await w.subscribe(svc);
        for (const amount of [200, 250, 300, 350, 400]) w.add({ chatId: `555${amount}`, ago: 1, outcome: 'credited', amount });
        await svc.runOnce(NOW);
        expect(paidTitles(w).sort()).toEqual(['Paid ₹200', 'Paid ₹250', 'Paid ₹300', 'Paid ₹350', 'Paid ₹400']);
        expect(w.sent.some((x) => x.payload.tag === 'review:summary')).toBe(false);
        await w.makeLive().runOnce(NOW + MIN);
        expect(paidTitles(w)).toHaveLength(5);
    });

    it('paid pushes do not use up the single "Block it?" pushes', async () => {
        const w = world();
        const svc = w.makeLive();
        await w.subscribe(svc);
        for (let i = 0; i < 4; i++) w.add({ chatId: `55501${i}`, ago: 2, outcome: 'credited', amount: 300 });
        await svc.runOnce(NOW);
        w.add({ chatId: '5550200', ago: 0, outcome: 'credited', amount: 50, reasons: ['EDITED_PICTURE'] }, NOW + MIN);
        await svc.runOnce(NOW + MIN);
        expect(w.sent.filter((x) => x.payload.lane === 'block').map((x) => x.payload.title)).toEqual(['Block it? ₹50']);
    });

    it('a failed paid push is sent again the next minute', async () => {
        const w = world();
        const svc = w.makeLive();
        const phone = await w.subscribe(svc);
        w.results.set(phone.endpoint, { ok: false, status: 500 });
        w.add({ ago: 1, outcome: 'credited', amount: 350 });
        await svc.runOnce(NOW);
        w.results.delete(phone.endpoint);
        await svc.runOnce(NOW + MIN);
        expect(paidTitles(w)).toEqual(['Paid ₹350']);
    });
});

describe('ReviewAlertsService: Check this payment (refused, may be genuine)', () => {
    const refusedSent = (w: ReturnType<typeof world>) => w.sent.filter((x) => x.payload.lane === 'refused').map((x) => x.payload);
    const botBlock = (ago: number, reasons = ['TXN_ID_DATE_MISMATCH']): RowSpec => ({
        ago, outcome: 'fraud_ask', reasons, amount: 150,
        ask: { kind: 'fraud', state: 'open', reasons, openedAt: new Date(NOW - ago * MIN), blockedAt: new Date(NOW - (ago - 5) * MIN) },
    });
    const systemMark = (chatId: string): ChatUser => ({ chatId, profile: 'ramya', canReply: 0, fakePaymentAt: new Date(NOW - 10 * MIN), fakePaymentBy: 'system:proof-gate' });

    it('live lanes: a chat the bot blocked on a soft sign gets one push and one alert row', async () => {
        const w = world();
        const svc = w.makeLive();
        await w.subscribe(svc);
        w.setUsers([systemMark('7001')]);
        w.add({ chatId: '7001', ...botBlock(20) });
        await svc.runOnce(NOW);
        expect(refusedSent(w)).toEqual([{
            type: 'review-alert', lane: 'refused', title: 'Check this payment ₹150', body: '₹150 refused · ramya1 · Blocked by bot',
            url: '/review?tab=all&result=not_credited&chat=7001', tag: 'review:refused:7001',
        }]);
        expect(w.alerts.docs).toEqual([expect.objectContaining({ _id: '7001:refused:2026-12-26', lane: 'refused', state: 'sent', reasons: ['blocked'] })]);
        await w.makeLive().runOnce(NOW + MIN);
        expect(refusedSent(w)).toHaveLength(1);
    });

    it('payee unreadable: sent when its wait ends with no new screenshot, also while the credit lane is held', async () => {
        const w = world();
        const svc = w.makeLive();
        await w.subscribe(svc);
        w.add({ chatId: '7002', ago: 0, amount: 100, outcome: 'other', reasons: ['PAYEE_UNKNOWN'], payee: 'unknown' });
        expect(await svc.runOnce(NOW)).toEqual(expect.objectContaining({ picked: 0 }));
        expect(await svc.runOnce(NOW + 5 * MIN)).toEqual({ skipped: 'nothing_new' });
        await svc.runOnce(NOW + 10 * MIN);
        expect(refusedSent(w).map((p) => p.body)).toEqual(['₹100 refused · ramya1 · Payee unreadable']);
    });

    it('a clear fake the bot blocked (persona payee) or a chat an operator marked fake: no push', async () => {
        const w = world();
        const svc = w.makeLive();
        await w.subscribe(svc);
        w.setUsers([systemMark('7003'), { chatId: '7004', profile: 'ramya', canReply: 0, fakePaymentAt: new Date(NOW - 2 * MIN), fakePaymentBy: 'tg-chats' }]);
        w.add({ chatId: '7003', ...botBlock(20, ['PERSONA_PAYEE']) });
        w.add({ chatId: '7004', ...botBlock(20) });
        await svc.runOnce(NOW);
        expect(refusedSent(w)).toEqual([]);
    });

    it('one push per chat and day: a second refused screenshot of a lower amount sends nothing', async () => {
        const w = world();
        const svc = w.makeLive();
        await w.subscribe(svc);
        w.setUsers([systemMark('7005')]);
        w.add({ chatId: '7005', ...botBlock(30) });
        await svc.runOnce(NOW);
        w.add({ chatId: '7005', ...botBlock(20), amount: 50 });
        await svc.runOnce(NOW + MIN);
        expect(refusedSent(w).map((p) => p.title)).toEqual(['Check this payment ₹150']);
    });
});

describe('ReviewAlertsService: No call yet (hand credit, no connected call in 15 min)', () => {
    it('no new screenshot fleet-wide: a credit hours after the screenshot is found, waits 15 min, then one push', async () => {
        const w = world();
        const svc = w.makeLive();
        await w.subscribe(svc);
        const r = w.add({ chatId: '6660001', ago: 180, amount: 100, outcome: 'old_time' });
        await svc.runOnce(NOW - 10 * MIN);
        expect(await svc.runOnce(NOW - 5 * MIN)).toEqual({ skipped: 'nothing_new' });
        w.handCredit(r, NOW);
        // The credit changes no createdAt; the job still looks (its own read), and nothing is due yet.
        expect(await svc.runOnce(NOW)).toEqual(expect.objectContaining({ picked: 0 }));
        expect(await svc.runOnce(NOW + 5 * MIN)).toEqual({ skipped: 'nothing_new' });
        expect(await svc.runOnce(NOW + 14 * MIN)).toEqual({ skipped: 'nothing_new' });
        expect(await svc.runOnce(NOW + 15 * MIN)).toEqual(expect.objectContaining({ picked: 1, sent: 1, summary: 0 }));
        expect(w.sent).toHaveLength(1);
        expect(w.sent[0].payload).toEqual(expect.objectContaining({
            lane: 'nocall', title: 'No call yet ₹100', url: '/review?tab=all&result=credited&chat=6660001',
        }));
        expect(w.alerts.docs).toEqual([expect.objectContaining({ _id: `${w.sent[0].payload.tag.split(':')[2]}:nocall`, lane: 'nocall', state: 'sent' })]);
        // Next minute and a process restart: not sent again.
        expect(await svc.runOnce(NOW + 16 * MIN)).toEqual({ skipped: 'nothing_new' });
        expect(await w.makeLive().runOnce(NOW + 17 * MIN)).toEqual(expect.objectContaining({ picked: 1, claimed: 0, sent: 0 }));
        expect(w.sent).toHaveLength(1);
    });

    it('a call that connects before the 15 min end: no push', async () => {
        const w = world();
        const svc = w.makeLive();
        await w.subscribe(svc);
        const r = w.add({ chatId: '6660002', ago: 30, amount: 150, outcome: 'old_time' });
        w.handCredit(r, NOW);
        await svc.runOnce(NOW);
        w.calls.set('6660002:ramya', { callProgress: { v7: { updatedAt: NOW + 6 * MIN } } });
        expect(await svc.runOnce(NOW + 15 * MIN)).toEqual(expect.objectContaining({ picked: 0, sent: 0 }));
        expect(w.proofs.callStamps).toHaveBeenLastCalledWith([{ chatId: '6660002', profile: 'ramya' }]);
        expect(w.sent).toHaveLength(0);
    });

    it('call stamps are read only when a hand credit is owed a call', async () => {
        const w = world();
        const svc = w.makeLive();
        await w.subscribe(svc);
        w.add({ chatId: '777', ago: 2, outcome: 'credited', amount: 500 });
        await svc.runOnce(NOW);
        expect(w.proofs.callStamps).not.toHaveBeenCalled();
    });

    it('each payment gets its own push: four at once are four pushes, never "N to review"', async () => {
        const w = world();
        const svc = w.makeLive();
        await w.subscribe(svc);
        for (const chat of ['6661', '6662', '6663', '6664']) w.add({ chatId: chat, ago: 40, amount: 100, handCreditAgo: 15 });
        expect(await svc.runOnce(NOW)).toEqual(expect.objectContaining({ picked: 4, sent: 4, summary: 0 }));
        expect(w.sent.map((x) => x.payload.lane)).toEqual(['nocall', 'nocall', 'nocall', 'nocall']);
    });
});
