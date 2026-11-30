/**
 * Promote Client API integration tests.
 *
 * Real MongoDB (memory server) + real service logic.
 * Only external dependencies (Telegram, bots, notifications) are mocked.
 *
 * Every assertion matches exact real-world expected behavior — return types,
 * field isolation, side-effect verification, and error contract.
 */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Model } from 'mongoose';
import { PromoteClient } from '../promote-clients/schemas/promote-client.schema';
import { PromoteClientService } from '../promote-clients/promote-client.service';
import {
    MongoTestContext, startMongo, stopMongo,
    createPromoteClientModel, makePromoteClientData, resetCounter,
    mockBotsService, mockTelegramService, mockUsersService,
    mockClientService, mockActiveChannelsService, mockChannelsService,
    mockSessionService,
} from './api-test-helpers';

// Mock external modules
jest.mock('telegram/Helpers', () => ({
    ...jest.requireActual('telegram/Helpers'),
    sleep: jest.fn(() => Promise.resolve()),
}));
jest.mock('../../utils/fetchWithTimeout', () => ({
    fetchWithTimeout: jest.fn(() => Promise.resolve({ ok: true })),
}));
jest.mock('../../utils/logbots', () => ({
    notifbot: jest.fn(() => 'https://example.test/mock-bot'),
}));

describe('Promote Client API', () => {
    let ctx: MongoTestContext;
    let PromoteClientModel: Model<PromoteClient>;
    let service: PromoteClientService;
    let botsService: ReturnType<typeof mockBotsService>;

    beforeAll(async () => {
        jest.setTimeout(60_000);
        ctx = await startMongo('promote-client-api-test');
        PromoteClientModel = createPromoteClientModel(ctx.connection);
        await PromoteClientModel.init();
    });

    beforeEach(() => {
        resetCounter();
        botsService = mockBotsService();
        service = new PromoteClientService(
            PromoteClientModel as any,
            mockTelegramService() as any,
            mockUsersService() as any,
            mockActiveChannelsService() as any,
            mockClientService([{ clientId: 'test-client-1', mobile: '15559999999' }]) as any,
            mockChannelsService() as any,
            { findAll: jest.fn().mockResolvedValue([]), existsByMobile: jest.fn().mockResolvedValue(false) } as any, // bufferClientService
            mockSessionService() as any,
            botsService as any,
        );
    });

    afterEach(async () => {
        await PromoteClientModel.deleteMany({});
    });

    afterAll(async () => {
        await stopMongo(ctx);
    });

    // ─── CREATE ──────────────────────────────────────────────────────────────

    describe('create()', () => {
        it('creates with all defaults and returns full document', async () => {
            const data = makePromoteClientData({ mobile: '15550100001' });
            const result = await service.create(data);

            // Input fields preserved
            expect(result.mobile).toBe('15550100001');
            expect(result.tgId).toBe(data.tgId);
            expect(result.channels).toBe(data.channels);
            expect(result.clientId).toBe(data.clientId);
            expect(result.availableDate).toBe(data.availableDate);
            expect(result.lastActive).toBeUndefined(); // retired 2026-11-20: not required, not written

            // Schema defaults applied
            expect(result.status).toBe('active');
            expect(result.message).toBe('Account is functioning properly');
            expect(result.inUse).toBe(false);
            expect(result.failedUpdateAttempts).toBe(0);
            expect(result.warmupJitter).toBeGreaterThanOrEqual(0);
            expect(result.warmupPhase).toBe('enrolled');
            expect(result.enrolledAt).toBeInstanceOf(Date);
            expect(result.lastUsed).toBeNull();
            expect(result.lastChecked).toBeNull();
            expect(result.lastUpdateAttempt).toBeNull();
            expect(result.lastUpdateFailure).toBeNull();
            expect(result.privacyUpdatedAt).toBeNull();
            expect(result.profilePicsUpdatedAt).toBeNull();
            expect(result.nameBioUpdatedAt).toBeNull();
            expect(result.profilePicsDeletedAt).toBeNull();
            expect(result.usernameUpdatedAt).toBeNull();
            expect(result.twoFASetAt).toBeNull();
            expect(result.otherAuthsRemovedAt).toBeNull();
            expect(result.organicActivityAt).toBeNull();
            expect(result.sessionRotatedAt).toBeNull();
            expect(result.assignedFirstName).toBeNull();
            expect(result.assignedLastName).toBeNull();
            expect(result.assignedBio).toBeNull();
            expect(result.assignedProfilePics).toEqual([]);

            // Timestamps auto-generated
            expect(result.createdAt).toBeInstanceOf(Date);
            expect(result.updatedAt).toBeInstanceOf(Date);
        });

        it('sends bot notification with correct content on create', async () => {
            const data = makePromoteClientData({ mobile: '15550100002', clientId: 'notif-test' });
            await service.create(data);

            expect(botsService.sendMessageByCategory).toHaveBeenCalledTimes(1);
            const [category, message] = botsService.sendMessageByCategory.mock.calls[0];
            expect(category).toBe('ACCOUNT_NOTIFICATIONS');
            expect(message.title).toBe('Promote created');
            expect(JSON.stringify(message.fields)).toContain('15550100002');
            expect(JSON.stringify(message.fields)).toContain('notif-test');
        });

        it('rejects duplicate mobile with MongoServerError 11000', async () => {
            await service.create(makePromoteClientData({ mobile: '15550100003' }));

            await expect(
                service.create(makePromoteClientData({ mobile: '15550100003', tgId: 'different' })),
            ).rejects.toMatchObject({ code: 11000 });
        });

        it('rejects active promote clients without a session', async () => {
            await expect(
                service.create(makePromoteClientData({ mobile: '15550100005', session: undefined as any })),
            ).rejects.toThrow(BadRequestException);
        });

        it('preserves explicit non-default values', async () => {
            const data = makePromoteClientData({
                mobile: '15550100004',
                status: 'inactive',
                message: 'custom msg',
                channels: 0,
            });
            const result = await service.create(data);
            expect(result.status).toBe('inactive');
            expect(result.message).toBe('custom msg');
            expect(result.channels).toBe(0);
        });
    });

    describe('rotateReadyPromoteClients()', () => {
        it('does not create a session for a READY account below the promotion runtime floor', async () => {
            const past = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
            await PromoteClientModel.create(makePromoteClientData({
                mobile: '15550100900', status: 'active', clientId: 'test-client-1',
                warmupPhase: 'ready', inUse: false, enrolledAt: past, channels: 229,
                privacyUpdatedAt: past, twoFASetAt: past, otherAuthsRemovedAt: past,
                profilePicsDeletedAt: past, nameBioUpdatedAt: past, usernameUpdatedAt: past, profilePicsUpdatedAt: past,
            }));
            const rotateSpy = jest.spyOn(service, 'rotateSession');

            await service.rotateReadyPromoteClients();

            expect((await service.findOne('15550100900'))!.warmupPhase).toBe('ready');
            expect(rotateSpy).not.toHaveBeenCalled();
        });

        it('rotates one complete READY account and leaves other candidates untouched', async () => {
            const past = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
            await PromoteClientModel.create(makePromoteClientData({
                mobile: '15550100901', status: 'active', clientId: 'test-client-1',
                warmupPhase: 'ready', inUse: false, enrolledAt: past, lastUsed: past, channels: 250,
                privacyUpdatedAt: past, twoFASetAt: past, otherAuthsRemovedAt: past,
                profilePicsDeletedAt: past, nameBioUpdatedAt: past, usernameUpdatedAt: past, profilePicsUpdatedAt: past,
            }));
            await PromoteClientModel.create(makePromoteClientData({
                mobile: '15550100902', status: 'active', clientId: 'test-client-1',
                warmupPhase: 'ready', inUse: true, enrolledAt: past, lastUsed: past, channels: 250,
                privacyUpdatedAt: past, twoFASetAt: past, otherAuthsRemovedAt: past,
                profilePicsDeletedAt: past, nameBioUpdatedAt: past, usernameUpdatedAt: past, profilePicsUpdatedAt: past,
            }));
            await PromoteClientModel.create(makePromoteClientData({
                mobile: '15550100903', status: 'active', clientId: 'test-client-1',
                warmupPhase: 'ready', inUse: false, enrolledAt: past, lastUsed: past, channels: 250,
                privacyUpdatedAt: past, twoFASetAt: past, otherAuthsRemovedAt: past,
                profilePicsDeletedAt: past, nameBioUpdatedAt: past, usernameUpdatedAt: past, profilePicsUpdatedAt: past,
            }));
            const rotateSpy = jest.spyOn(service, 'rotateSession').mockImplementation(async (mobile) => {
                await service.update(mobile, {
                    warmupPhase: 'session_rotated' as any,
                    sessionRotatedAt: new Date(),
                });
                return true;
            });

            await service.rotateReadyPromoteClients();

            expect((await service.findOne('15550100901'))!.warmupPhase).toBe('session_rotated');
            expect((await service.findOne('15550100902'))!.warmupPhase).toBe('ready');
            expect((await service.findOne('15550100903'))!.warmupPhase).toBe('ready');
            expect(rotateSpy).toHaveBeenCalledWith('15550100901');
            expect((service as any).checkingPromoteClientsSince).toBe(0);
        });

        it('attempts only one actual session rotation when the first attempt fails', async () => {
            const past = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
            for (const mobile of ['15550100911', '15550100912']) {
                await PromoteClientModel.create(makePromoteClientData({
                    mobile, status: 'active', clientId: 'test-client-1',
                    warmupPhase: 'ready', inUse: false, enrolledAt: past, channels: 250,
                    privacyUpdatedAt: past, twoFASetAt: past, otherAuthsRemovedAt: past,
                    profilePicsDeletedAt: past, nameBioUpdatedAt: past, usernameUpdatedAt: past, profilePicsUpdatedAt: past,
                }));
            }
            const rotateSpy = jest.spyOn(service, 'rotateSession').mockResolvedValue(false);

            await service.rotateReadyPromoteClients();

            expect(rotateSpy).toHaveBeenCalledTimes(1);
            expect(rotateSpy).toHaveBeenCalledWith('15550100911');
            expect((await service.findOne('15550100911'))!.failedUpdateAttempts).toBe(1);
            expect((await service.findOne('15550100912'))!.warmupPhase).toBe('ready');
        });

        it('defers incomplete READY metadata and rotates the next complete candidate', async () => {
            const past = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
            const readyFields = {
                status: 'active' as const, clientId: 'test-client-1', warmupPhase: 'ready' as const, inUse: false,
                enrolledAt: past, channels: 250, privacyUpdatedAt: past, twoFASetAt: past,
                otherAuthsRemovedAt: past, profilePicsDeletedAt: past, nameBioUpdatedAt: past,
                usernameUpdatedAt: past,
            };
            await PromoteClientModel.create(makePromoteClientData({
                mobile: '15550100921', ...readyFields, profilePicsUpdatedAt: null,
            }));
            await PromoteClientModel.create(makePromoteClientData({
                mobile: '15550100922', ...readyFields, profilePicsUpdatedAt: past,
            }));
            const rotateSpy = jest.spyOn(service, 'rotateSession').mockImplementation(async (mobile) => {
                await service.update(mobile, {
                    warmupPhase: 'session_rotated' as any,
                    sessionRotatedAt: new Date(),
                });
                return true;
            });

            await service.rotateReadyPromoteClients();

            expect((await service.findOne('15550100921'))!.warmupPhase).toBe('ready');
            expect(rotateSpy).toHaveBeenCalledTimes(1);
            expect(rotateSpy).toHaveBeenCalledWith('15550100922');
        });
    });

    // ─── FIND ────────────────────────────────────────────────────────────────

    describe('findOne()', () => {
        it('returns the exact document by mobile', async () => {
            const data = makePromoteClientData({ mobile: '15550200001' });
            await service.create(data);

            const found = await service.findOne('15550200001');
            expect(found.mobile).toBe('15550200001');
            expect(found.tgId).toBe(data.tgId);
            expect(found.channels).toBe(data.channels);
        });

        it('throws NotFoundException with descriptive message for unknown mobile', async () => {
            await expect(service.findOne('15559999999'))
                .rejects.toThrow(NotFoundException);
            await expect(service.findOne('15559999999'))
                .rejects.toThrow('PromoteClient with mobile 15559999999 not found');
        });

        it('returns null with throwErr=false for unknown mobile', async () => {
            const result = await service.findOne('15559999999', false);
            expect(result).toBeNull();
        });

        it('requires exact country-code mobile lookup', async () => {
            await service.create(makePromoteClientData({
                mobile: '917989706213',
                tgId: 'tg-canonical-promote',
                channels: 144,
            }));

            const found = await service.findOne('917989706213');

            expect(found?.mobile).toBe('917989706213');
            expect(found?.tgId).toBe('tg-canonical-promote');
            expect(found?.channels).toBe(144);
            await expect(service.findOne('7989706213')).rejects.toThrow('mobile must include country code');
        });
    });

    describe('findAll()', () => {
        it('returns all promote clients regardless of status', async () => {
            await service.create(makePromoteClientData({ mobile: '15550300001', status: 'active' }));
            await service.create(makePromoteClientData({ mobile: '15550300002', status: 'inactive' }));

            const all = await service.findAll();
            expect(all).toHaveLength(2);
            const mobiles = all.map(c => c.mobile).sort();
            expect(mobiles).toEqual(['15550300001', '15550300002']);
        });

        it('filters by status=active — excludes inactive', async () => {
            await service.create(makePromoteClientData({ mobile: '15550300003', status: 'active' }));
            await service.create(makePromoteClientData({ mobile: '15550300004', status: 'inactive' }));

            const active = await service.findAll('active');
            expect(active).toHaveLength(1);
            expect(active[0].mobile).toBe('15550300003');
            expect(active[0].status).toBe('active');
        });

        it('returns empty array when collection is empty', async () => {
            const all = await service.findAll();
            expect(all).toEqual([]);
            expect(Array.isArray(all)).toBe(true);
        });
    });

    // ─── UPDATE (PATCH) ──────────────────────────────────────────────────────

    describe('update()', () => {
        it('updates only the specified field — others unchanged', async () => {
            await service.create(makePromoteClientData({
                mobile: '15550400001', channels: 100, warmupPhase: null,
            }));

            const updated = await service.update('15550400001', { channels: 250 });
            expect(updated.channels).toBe(250);
            // These must remain unchanged
            expect(updated.mobile).toBe('15550400001');
            expect(updated.warmupPhase).toBe('enrolled');
            expect(updated.status).toBe('active');
            expect(updated.inUse).toBe(false);
        });

        it('updates warmupPhase through valid enum transitions', async () => {
            await service.create(makePromoteClientData({ mobile: '15550400002' }));

            const phases = ['enrolled', 'settling', 'identity', 'growing', 'maturing', 'ready', 'session_rotated'] as const;
            for (const phase of phases) {
                const updated = await service.update('15550400002', { warmupPhase: phase });
                expect(updated.warmupPhase).toBe(phase);
            }
        });

        it('updates multiple fields atomically', async () => {
            await service.create(makePromoteClientData({ mobile: '15550400003' }));
            const now = new Date();

            const updated = await service.update('15550400003', {
                warmupPhase: 'maturing',
                channels: 200,
                lastUpdateAttempt: now,
            });
            expect(updated.warmupPhase).toBe('maturing');
            expect(updated.channels).toBe(200);
            expect(updated.lastUpdateAttempt.getTime()).toBe(now.getTime());
        });

        it('throws NotFoundException for unknown mobile', async () => {
            await expect(service.update('15559999999', { channels: 50 }))
                .rejects.toThrow(NotFoundException);
        });

        it('preserves fields not in the update', async () => {
            await service.create(makePromoteClientData({
                mobile: '15550400004', channels: 150,
            }));

            await service.update('15550400004', { warmupPhase: 'settling' });
            const found = await service.findOne('15550400004');
            expect(found.channels).toBe(150);
            expect(found.warmupPhase).toBe('settling');
        });

        it('updates updatedAt timestamp', async () => {
            const created = await service.create(makePromoteClientData({ mobile: '15550400005' }));
            const originalUpdatedAt = created.updatedAt;

            await new Promise(r => setTimeout(r, 50));
            const updated = await service.update('15550400005', { channels: 999 });
            expect(updated.updatedAt.getTime()).toBeGreaterThan(originalUpdatedAt.getTime());
        });

        it('rejects blank session updates', async () => {
            await service.create(makePromoteClientData({ mobile: '15550400006' }));

            await expect(service.update('15550400006', { session: '   ' }))
                .rejects.toThrow(BadRequestException);
        });
    });

    // ─── CREATE OR UPDATE (PUT) ──────────────────────────────────────────────

    describe('createOrUpdate()', () => {
        it('creates a new doc when mobile does not exist and verifies defaults', async () => {
            const data = makePromoteClientData({ mobile: '15550500001' });
            const result = await service.createOrUpdate('15550500001', data);

            expect(result.mobile).toBe('15550500001');
            expect(result.status).toBe('active');
            expect(result.inUse).toBe(false);
            const count = await PromoteClientModel.countDocuments({ mobile: '15550500001' });
            expect(count).toBe(1);
        });

        it('updates existing doc without creating duplicate', async () => {
            await service.create(makePromoteClientData({ mobile: '15550500002', channels: 50 }));

            const updated = await service.createOrUpdate('15550500002', makePromoteClientData({
                mobile: '15550500002', channels: 200,
            }));
            expect(updated.channels).toBe(200);

            const count = await PromoteClientModel.countDocuments({ mobile: '15550500002' });
            expect(count).toBe(1);
        });

        it('does not update existing country-code doc from a short mobile', async () => {
            await service.create(makePromoteClientData({
                mobile: '917989706213',
                channels: 50,
                clientId: 'client-original',
            }));

            await expect(service.createOrUpdate('7989706213', makePromoteClientData({
                mobile: '7989706213',
                channels: 220,
                clientId: 'client-updated',
            }))).rejects.toThrow('mobile must include country code');

            const existing = await service.findOne('917989706213');
            expect(existing).toMatchObject({
                channels: 50,
                clientId: 'client-original',
            });
            await expect(PromoteClientModel.countDocuments()).resolves.toBe(1);
        });
    });

    // ─── UPDATE STATUS ──────────────────────────────────────────────────────

    describe('updateStatus()', () => {
        it('inactive: sets status, message, clears inUse, sends notification', async () => {
            await PromoteClientModel.create(makePromoteClientData({
                mobile: '15550600001', inUse: true, status: 'active',
            }));

            const updated = await service.updateStatus('15550600001', 'inactive', 'banned by TG');
            expect(updated.status).toBe('inactive');
            expect(updated.inUse).toBe(false);
            expect(updated.message).toBe('banned by TG');

            // Notification sent with correct details
            expect(botsService.sendMessageByCategory).toHaveBeenCalledWith(
                'ACCOUNT_NOTIFICATIONS',
                expect.objectContaining({ fields: expect.arrayContaining([{ label: 'Mobile', value: '15550600001' }]) }),
            );
            const notifMsg = botsService.sendMessageByCategory.mock.calls[0][1];
            expect(JSON.stringify(notifMsg)).toContain('inactive');
            expect(JSON.stringify(notifMsg)).toContain('banned by TG');
        });

        it('active: sets status, does NOT touch inUse', async () => {
            await PromoteClientModel.create(makePromoteClientData({
                mobile: '15550600002', inUse: false, status: 'inactive',
            }));

            const updated = await service.updateStatus('15550600002', 'active', 'restored');
            expect(updated.status).toBe('active');
            // inUse must NOT be changed on activate — only cleared on deactivate
            expect(updated.inUse).toBe(false);
            expect(updated.message).toBe('restored');
        });

        it('active without message: preserves old message (service-level behavior)', async () => {
            await PromoteClientModel.create(makePromoteClientData({
                mobile: '15550600003', status: 'inactive', message: 'old reason',
            }));

            const updated = await service.updateStatus('15550600003', 'active');
            expect(updated.status).toBe('active');
            // No message passed → updateData has no message key → old value preserved
            expect(updated.message).toBe('old reason');
        });

        it('rejects activation when the stored session is missing', async () => {
            await PromoteClientModel.create(makePromoteClientData({
                mobile: '15550600004',
                status: 'inactive',
                session: undefined as any,
            }));

            await expect(service.updateStatus('15550600004', 'active'))
                .rejects.toThrow(BadRequestException);
        });
    });

    // ─── MARK AS ACTIVE ─────────────────────────────────────────────────────

    describe('markAsActive()', () => {
        it('activates with default message "Account is functioning properly"', async () => {
            await PromoteClientModel.create(makePromoteClientData({
                mobile: '15550650001', status: 'inactive', message: 'old ban message',
            }));

            const result = await service.markAsActive('15550650001');
            expect(result.status).toBe('active');
            expect(result.message).toBe('Account is functioning properly');
        });

        it('activates with custom message', async () => {
            await PromoteClientModel.create(makePromoteClientData({
                mobile: '15550650002', status: 'inactive',
            }));

            const result = await service.markAsActive('15550650002', 'manually restored');
            expect(result.status).toBe('active');
            expect(result.message).toBe('manually restored');
        });
    });

    // ─── MARK AS INACTIVE (deactivate) ──────────────────────────────────────

    describe('markAsInactive()', () => {
        it('sets inactive + inUse=false and passes reason as message', async () => {
            await PromoteClientModel.create(makePromoteClientData({
                mobile: '15550700001', inUse: true, status: 'active',
            }));

            const result = await service.markAsInactive('15550700001', 'health check failed', undefined, { operator: true });
            expect(result.status).toBe('inactive');
            expect(result.inUse).toBe(false);
            expect(result.message).toBe('health check failed');
        });

        it('returns null (not throw) for unknown mobile — error swallowed', async () => {
            const result = await service.markAsInactive('15559999999', 'test');
            expect(result).toBeNull();
        });

        it('does not affect other promote clients for same clientId', async () => {
            await PromoteClientModel.create(makePromoteClientData({
                mobile: '15550700002', clientId: 'shared', inUse: false, status: 'active',
            }));
            await PromoteClientModel.create(makePromoteClientData({
                mobile: '15550700003', clientId: 'shared', inUse: true, status: 'active',
            }));

            await service.markAsInactive('15550700003', 'banned');

            const other = await PromoteClientModel.findOne({ mobile: '15550700002' }).lean();
            expect(other.status).toBe('active');
            expect(other.inUse).toBe(false);
        });
    });

    // ─── UPDATE LAST USED ────────────────────────────────────────────────────

    describe('updateLastUsed()', () => {
        it('sets lastUsed to current time, does NOT change inUse or status', async () => {
            const beforeCall = new Date();
            await PromoteClientModel.create(makePromoteClientData({
                mobile: '15550800001', inUse: false, status: 'active', lastUsed: null,
            }));

            const updated = await service.updateLastUsed('15550800001');
            expect(updated.lastUsed).toBeInstanceOf(Date);
            expect(updated.lastUsed.getTime()).toBeGreaterThanOrEqual(beforeCall.getTime());
            expect(updated.lastUsed.getTime()).toBeLessThanOrEqual(Date.now());
            // These must NOT change
            expect(updated.inUse).toBe(false);
            expect(updated.status).toBe('active');
        });
    });

    // ─── RESET FAILURES ─────────────────────────────────────────────────────

    describe('resetFailures (via update)', () => {
        it('resets failure counters without touching other fields', async () => {
            await PromoteClientModel.create(makePromoteClientData({
                mobile: '15550900001',
                failedUpdateAttempts: 5,
                lastUpdateFailure: new Date('2026-04-01'),
                warmupPhase: 'settling',
                channels: 100,
            }));

            const updated = await service.update('15550900001', {
                failedUpdateAttempts: 0,
                lastUpdateFailure: null,
            });
            expect(updated.failedUpdateAttempts).toBe(0);
            expect(updated.lastUpdateFailure).toBeNull();
            // Other fields unchanged
            expect(updated.warmupPhase).toBe('settling');
            expect(updated.channels).toBe(100);
        });
    });

    // ─── RETIRED lastActive (owner 2026-11-20) ──────────────────────────────

    describe('lastActive is retired', () => {
        it('create() accepts an old caller\'s lastActive but never stores it', async () => {
            await service.create(makePromoteClientData({ mobile: '15551007001', lastActive: '2026-04-01' } as any));
            const raw = await PromoteClientModel.collection.findOne({ mobile: '15551007001' });
            expect(raw).not.toBeNull();
            expect(raw).not.toHaveProperty('lastActive');
        });

        it('update() never writes lastActive; an existing value is left as it is', async () => {
            await service.create(makePromoteClientData({ mobile: '15551007002' }));
            await PromoteClientModel.collection.updateOne({ mobile: '15551007002' }, { $set: { lastActive: 'today' } });
            await service.update('15551007002', { lastActive: '2099-01-01', channels: 7 } as any);
            const raw = await PromoteClientModel.collection.findOne({ mobile: '15551007002' });
            expect(raw).toMatchObject({ lastActive: 'today', channels: 7 });
            await service.createOrUpdate('15551007002', { lastActive: '2099-02-02', channels: 8 } as any);
            expect(await PromoteClientModel.collection.findOne({ mobile: '15551007002' })).toMatchObject({ lastActive: 'today', channels: 8 });
        });
    });

    // ─── DELETE ──────────────────────────────────────────────────────────────

    describe('remove()', () => {
        it('deletes doc from DB and returns void', async () => {
            await service.create(makePromoteClientData({ mobile: '15551000001' }));

            const result = await service.remove('15551000001');
            expect(result).toBeUndefined(); // remove returns void

            const dbDoc = await PromoteClientModel.findOne({ mobile: '15551000001' }).lean();
            expect(dbDoc).toBeNull();
        });

        it('throws NotFoundException for unknown mobile', async () => {
            await expect(service.remove('15559999999')).rejects.toThrow('not found');
            // Verify no accidental side-effect docs
            const count = await PromoteClientModel.countDocuments({});
            expect(count).toBe(0);
        });

        it('does not affect other documents', async () => {
            await service.create(makePromoteClientData({ mobile: '15551000002' }));
            await service.create(makePromoteClientData({ mobile: '15551000003' }));

            await service.remove('15551000002');

            const remaining = await PromoteClientModel.find({}).lean();
            expect(remaining).toHaveLength(1);
            expect(remaining[0].mobile).toBe('15551000003');
        });

        it('logs one greppable line per decision: deleted, no_row, error (owner 2026-11-20)', async () => {
            const logger = (service as any).logger;
            const log = jest.spyOn(logger, 'log');
            const err = jest.spyOn(logger, 'error');
            const lines = () => [...log.mock.calls, ...err.mock.calls].map((c) => String(c[0])).filter((l) => l.startsWith('pool-client-delete '));

            await service.create(makePromoteClientData({ mobile: '15551004321' }));
            await service.remove('15551004321', 'bad\nsession');
            expect(lines()).toEqual(['pool-client-delete kind=deleted pool=promote mobile=****4321 reason=bad session']);

            log.mockClear(); err.mockClear();
            await expect(service.remove('15559998765')).rejects.toThrow();
            expect(lines()).toEqual(['pool-client-delete kind=no_row pool=promote mobile=****8765 reason=manual removal']);

            log.mockClear(); err.mockClear();
            await service.create(makePromoteClientData({ mobile: '15551001111' }));
            const del = jest.spyOn((service as any).promoteClientModel, 'deleteOne').mockImplementationOnce(() => ({ exec: async () => { throw new Error('mongo down'); } }) as any);
            await expect(service.remove('15551001111', 'x')).rejects.toThrow();
            expect(lines()).toEqual(['pool-client-delete kind=error pool=promote mobile=****1111 reason=x']);
            expect(await PromoteClientModel.countDocuments({ mobile: '15551001111' })).toBe(1);
            del.mockRestore();

            // Malformed mobile: rejected (HTTP 400 as before) and logged as error with no digits leaked.
            log.mockClear(); err.mockClear();
            await expect(service.remove('not-a\nmobile', 'x')).rejects.toMatchObject({ status: 400 });
            expect(lines()).toEqual(['pool-client-delete kind=error pool=promote mobile=none reason=x']);
            log.mockRestore(); err.mockRestore();
        });
    });

    // ─── EXECUTE QUERY ──────────────────────────────────────────────────────

    describe('executeQuery()', () => {
        it('runs a MongoDB filter and returns matching docs only', async () => {
            await service.create(makePromoteClientData({ mobile: '15551100001', channels: 50 }));
            await service.create(makePromoteClientData({ mobile: '15551100002', channels: 200 }));
            await service.create(makePromoteClientData({ mobile: '15551100003', channels: 150 }));

            const results = await service.executeQuery({ channels: { $gte: 150 } });
            expect(results).toHaveLength(2);
            const mobiles = results.map(r => r.mobile).sort();
            expect(mobiles).toEqual(['15551100002', '15551100003']);
        });

        it('supports sort and limit', async () => {
            await service.create(makePromoteClientData({ mobile: '15551100004', channels: 300 }));
            await service.create(makePromoteClientData({ mobile: '15551100005', channels: 100 }));
            await service.create(makePromoteClientData({ mobile: '15551100006', channels: 200 }));

            const results = await service.executeQuery({}, { channels: 1 }, 2);
            expect(results).toHaveLength(2);
            expect(results[0].channels).toBe(100);
            expect(results[1].channels).toBe(200);
        });

        it('throws BadRequestException on null query', async () => {
            await expect(service.executeQuery(null as any)).rejects.toThrow('Query is invalid');
        });
    });

    // ─── PROMOTE-SPECIFIC: getPromoteClientsByStatus ─────────────────────────

    describe('getPromoteClientsByStatus()', () => {
        it('returns only clients with matching status', async () => {
            await service.create(makePromoteClientData({ mobile: '15551200001', status: 'active' }));
            await service.create(makePromoteClientData({ mobile: '15551200002', status: 'inactive' }));
            await service.create(makePromoteClientData({ mobile: '15551200003', status: 'active' }));

            const active = await service.getPromoteClientsByStatus('active');
            expect(active).toHaveLength(2);
            const mobiles = active.map(c => c.mobile).sort();
            expect(mobiles).toEqual(['15551200001', '15551200003']);

            const inactive = await service.getPromoteClientsByStatus('inactive');
            expect(inactive).toHaveLength(1);
            expect(inactive[0].mobile).toBe('15551200002');
        });
    });

    // ─── PROMOTE-SPECIFIC: getPromoteClientsWithMessages ─────────────────────

    describe('getPromoteClientsWithMessages()', () => {
        it('returns mobile, status, message, clientId, lastUsed for all clients', async () => {
            await service.create(makePromoteClientData({
                mobile: '15551300001',
                clientId: 'client-a',
            }));
            await service.create(makePromoteClientData({
                mobile: '15551300002',
                clientId: 'client-b',
                status: 'inactive',
                message: 'banned',
            }));

            const msgs = await service.getPromoteClientsWithMessages();
            expect(msgs).toHaveLength(2);

            const banned = msgs.find((m: any) => m.mobile === '15551300002');
            expect(banned?.status).toBe('inactive');
            expect(banned?.message).toBe('banned');
            expect(banned?.clientId).toBe('client-b');
        });
    });

    // ─── SCHEMA DEFAULTS ────────────────────────────────────────────────────

    describe('schema defaults', () => {
        it('sets correct defaults on raw creation', async () => {
            const doc = await PromoteClientModel.create(makePromoteClientData());
            const found = await PromoteClientModel.findOne({ mobile: doc.mobile }).lean();

            expect(found?.status).toBe('active');
            expect(found?.inUse).toBe(false);
            expect(found?.failedUpdateAttempts).toBe(0);
            expect(found?.warmupJitter).toBe(0);
            expect(found?.warmupPhase).toBe('enrolled');
            expect(found?.enrolledAt).toBeInstanceOf(Date);
            expect(found?.lastUsed).toBeNull();
            expect(found?.assignedFirstName).toBeNull();
            expect(found?.assignedLastName).toBeNull();
            expect(found?.assignedBio).toBeNull();
            expect(found?.assignedProfilePics).toEqual([]);
            expect(found?.message).toBe('Account is functioning properly');
        });
    });

    // ─── FIELD ISOLATION ────────────────────────────────────────────────────

    describe('field isolation', () => {
        it('updating doc A does not affect doc B', async () => {
            await service.create(makePromoteClientData({ mobile: '15551500001', channels: 100 }));
            await service.create(makePromoteClientData({ mobile: '15551500002', channels: 200 }));

            await service.update('15551500001', { channels: 999 });

            const docB = await PromoteClientModel.findOne({ mobile: '15551500002' }).lean();
            expect(docB.channels).toBe(200);
        });

        it('deactivating doc A does not deactivate doc B', async () => {
            await PromoteClientModel.create(makePromoteClientData({
                mobile: '15551500003', clientId: 'client-iso-a', status: 'active', inUse: true,
            }));
            await PromoteClientModel.create(makePromoteClientData({
                mobile: '15551500004', clientId: 'client-iso-b', status: 'active', inUse: true,
            }));

            await service.updateStatus('15551500003', 'inactive', 'banned');

            const docB = await PromoteClientModel.findOne({ mobile: '15551500004' }).lean();
            expect(docB.status).toBe('active');
            expect(docB.inUse).toBe(true);
        });
    });

    // ─── CONSISTENCY WITH BUFFER ─────────────────────────────────────────────

    describe('consistency with buffer client behavior', () => {
        it('inactive status clears inUse (same as buffer)', async () => {
            await PromoteClientModel.create(makePromoteClientData({
                mobile: '15551600001', inUse: true, status: 'active',
            }));

            const updated = await service.updateStatus('15551600001', 'inactive', 'test');
            expect(updated.inUse).toBe(false);
        });

        it('markAsActive resets message to default (same as buffer activate)', async () => {
            await PromoteClientModel.create(makePromoteClientData({
                mobile: '15551600002', status: 'inactive', message: 'was banned',
            }));

            const updated = await service.markAsActive('15551600002');
            expect(updated.message).toBe('Account is functioning properly');
        });
    });
});
