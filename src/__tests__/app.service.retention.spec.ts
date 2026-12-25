jest.mock('../utils/bot-notice', () => ({
  sendBotNotice: jest.fn().mockResolvedValue({ sent: true }),
}));

import { AppService } from '../app.service';
import { sendBotNotice } from '../utils/bot-notice';

describe('AppService user-data/timestamp retention', () => {
  const summary = { scanned: 3, deleted: 2 };
  function makeService(overrides: Record<string, unknown> = {}): any {
    const service = Object.assign(Object.create(AppService.prototype), {
      userDataService: {},
      timestampService: { clear: jest.fn().mockResolvedValue({}) },
      userDataRetention: { run: jest.fn().mockResolvedValue(summary) },
      logger: { log: jest.fn(), error: jest.fn() },
      ...overrides,
    });
    return service;
  }

  beforeEach(() => (sendBotNotice as jest.Mock).mockClear());

  // Owner 2026-12-25: the nightly job clears the timestamps heartbeat, then runs the userData clean-up
  // (UserDataRetentionService: archive first, every persona and payment store checked).
  it('clears the timestamps heartbeat, then runs the userData clean-up and returns its summary', async () => {
    const service = makeService();

    const outcome = await service.runUserDataRetention();

    expect(service.timestampService.clear).toHaveBeenCalledTimes(1);
    expect(service.userDataRetention.run).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ userDataRetention: summary });
    expect(service.logger.error).not.toHaveBeenCalled();
    expect(sendBotNotice).not.toHaveBeenCalled();
  });

  it('reports a timestamps clear failure as such and still runs the clean-up', async () => {
    const service = makeService({
      timestampService: { clear: jest.fn().mockRejectedValue(new Error("Updating the path 'updatedAt' would create a conflict")) },
    });

    await service.runUserDataRetention();

    const errors = service.logger.error.mock.calls.map(([message]: [string]) => message);
    expect(errors).toEqual([expect.stringContaining('timestamps clear failed')]);
    expect(service.userDataRetention.run).toHaveBeenCalledTimes(1);
  });

  it('alerts through the bot path and rethrows when the clean-up fails (ids masked)', async () => {
    const service = makeService({
      userDataRetention: { run: jest.fn().mockRejectedValue(new Error('payment_event unreadable for 1234567890')) },
    });

    await expect(service.runUserDataRetention()).rejects.toThrow('payment_event unreadable');

    expect(sendBotNotice).toHaveBeenCalledWith('notif', expect.objectContaining({ severity: 'error', title: 'userData clean-up failed' }));
    const notice = (sendBotNotice as jest.Mock).mock.calls[0][1];
    expect(notice.summary).toContain('****7890');
    expect(notice.summary).not.toContain('1234567890');
  });
});
