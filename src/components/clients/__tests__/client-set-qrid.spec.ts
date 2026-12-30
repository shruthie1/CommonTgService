jest.mock('../../../utils/fetchWithTimeout', () => ({ fetchWithTimeout: jest.fn(async () => undefined) }));
jest.mock('../../../utils/bot-notice', () => ({ sendBotNotice: jest.fn().mockResolvedValue({ sent: true }) }));
jest.mock('../../Telegram/utils/connection-manager', () => ({
  connectionManager: { getClient: jest.fn(), unregisterClient: jest.fn(async () => undefined), shutdown: jest.fn(async () => undefined) },
}));

import { sendBotNotice } from '../../../utils/bot-notice';
import { ClientService } from '../client.service';

/** setQrIdIf (UPI accounts job): conditional on the old qrId, cache updated, no per-client notice. */
describe('ClientService.setQrIdIf', () => {
  function make(result: unknown) {
    const exec = jest.fn(async () => result);
    const findOneAndUpdate = jest.fn(() => ({ lean: () => ({ exec }) }));
    const svc = Object.create(ClientService.prototype) as any;
    svc.isInitialized = true;
    svc.clientModel = { findOneAndUpdate };
    svc.clientsMap = new Map();
    svc.executeWithRetry = (fn: () => Promise<unknown>) => fn();
    svc.performPostUpdateTasks = jest.fn();
    svc.logger = { log: jest.fn(), warn: jest.fn() };
    return { svc, findOneAndUpdate };
  }

  it('writes only while qrId still holds the expected value, and refreshes the cache', async () => {
    const { svc, findOneAndUpdate } = make({ clientId: 'c1', qrId: 'new.id@ybl' });
    await expect(svc.setQrIdIf('c1', 'old.id@ybl', 'new.id@ybl')).resolves.toBe(true);
    expect(findOneAndUpdate).toHaveBeenCalledWith({ clientId: 'c1', qrId: 'old.id@ybl' }, { $set: { qrId: 'new.id@ybl' } }, { returnDocument: 'after' });
    expect(svc.clientsMap.get('c1')).toEqual({ clientId: 'c1', qrId: 'new.id@ybl' });
    expect(svc.performPostUpdateTasks).toHaveBeenCalledTimes(1);
    expect(sendBotNotice).not.toHaveBeenCalled();
  });

  it('returns false when the qrId changed meanwhile; no cache change', async () => {
    const { svc } = make(null);
    await expect(svc.setQrIdIf('c1', 'old.id@ybl', 'new.id@ybl')).resolves.toBe(false);
    expect(svc.clientsMap.size).toBe(0);
  });

  it('no current qrId matches missing, null or empty; an empty target is refused', async () => {
    const { svc, findOneAndUpdate } = make({ clientId: 'c1', qrId: 'new.id@ybl' });
    await svc.setQrIdIf('c1', null, 'new.id@ybl');
    expect((findOneAndUpdate.mock.calls[0] as any[])[0]).toEqual({ clientId: 'c1', $or: [{ qrId: { $exists: false } }, { qrId: null }, { qrId: '' }] });
    await expect(svc.setQrIdIf('c1', 'old.id@ybl', '  ')).rejects.toMatchObject({ status: 400 });
  });
});
