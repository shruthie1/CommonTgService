import { formatRichMessageHtml, telemetryToRich } from '../rich-message';
import { AppService } from '../../app.service';

// What the live payment site posts (analytics.ts: escaped text, "Name:" prefix bolded, \n\n padding).
const head = '<b>keerthi2</b> · <code>2409:40d0:2403:852f:8000::</code>\n\n';
// As BotsService renders it: the notice's source (the site user) is the first line.
const render = (text: string) => { const input = telemetryToRich(text); return formatRichMessageHtml(input, { prefix: input.source }); };

async function send(message: string) {
  jest.useFakeTimers();
  const botsService = { sendMessageByCategory: jest.fn().mockResolvedValue(true), sendHtmlByCategory: jest.fn() };
  const service = Object.assign(Object.create(AppService.prototype), { botsService });
  try {
    const resp = await service.sendPaymentTelemetry(message);
    jest.advanceTimersByTime(12_000);
    await Promise.resolve();
    const [category, input] = botsService.sendMessageByCategory.mock.calls[0];
    expect(botsService.sendHtmlByCategory).not.toHaveBeenCalled();
    return { resp, category, input };
  } finally {
    service.onModuleDestroy();
    jest.useRealTimers();
  }
}

describe('payment telemetry cards (client line first, no IP)', () => {
  test('a chat message is the client line plus one quote, with no title line', async () => {
    const { resp, category, input } = await send(`${head}\n\n<b>Kirthi Gowda:</b> Hii babiee....!!\n\n`);
    expect(resp).toEqual({ ok: true });
    expect(category).toBe('WEB_TELEMETRY');
    const html = formatRichMessageHtml(input, { prefix: input.source });
    expect(html).toBe('<b>keerthi2</b>\n<blockquote>Kirthi Gowda: Hii babiee....!!</blockquote>');
    expect(html).not.toContain('2409');
  });

  test('multi-line user text keeps its line breaks and stays escaped', () => {
    expect(render(`${head}<b>User:</b> line one\nline two\nthree &amp; &lt;b&gt;`)).toBe('<b>keerthi2</b>\n<blockquote>User: line one<br/>line two<br/>three &amp; &lt;b&gt;</blockquote>');
  });

  test('the signup form is a field table; internal send-code fields are dropped', () => {
    const phoneStep = JSON.stringify({ phoneNumber: '9876543210', phoneCountryCode: '+91', otp: '', password: '', firstName: 'Ravi', lastName: '', phoneCodeHash: 'abc', codeLength: 5 });
    expect(render(`${head}${phoneStep}`)).toBe('<b>keerthi2</b>\n<table bordered striped compact><tr><th colspan="2">Signup: phone</th></tr><tr><td><b>Name</b></td><td>Ravi</td></tr><tr><td><b>Phone</b></td><td><code>+919876543210</code></td></tr></table>');
    const codeStep = JSON.stringify({ phoneNumber: '9876543210', phoneCountryCode: '+91', otp: '12345', password: 'pw', codeType: 'app', deliveryMessage: 'Code sent' });
    const html = render(`${head}${codeStep}`);
    expect(html).toContain('Signup: code');
    expect(html).toContain('<tr><td><b>Code</b></td><td><code>12345</code></td></tr><tr><td><b>2FA</b></td><td><code>pw</code></td></tr>');
    expect(html).not.toMatch(/codeType|deliveryMessage/);
  });

  test('any other JSON object becomes one row per non-empty key', () => {
    expect(render(`${head}{"a":"1","b":""}`)).toBe('<b>keerthi2</b>\n<table bordered striped compact><tr><th colspan="2">Form</th></tr><tr><td><b>a</b></td><td><code>1</code></td></tr></table>');
  });

  test('strips IPv4 and IPv6 from colon-delimited analytics.ts headers', () => {
    expect(render('keerthi2:2409:40d0:2403:852f:8000::\n\nPayButton')).toBe('<b>keerthi2</b><br/><br/><b>Tapped Pay</b><br/>');
    expect(render('ramya2:122.161.48.9\n\nChatIncomingCallPromptAccepted:ramya2')).toBe('<b>ramya2</b><br/><br/><b>Incoming call prompt · accepted</b><br/>');
  });

  test('event codes read as clean, scannable labels', () => {
    const title = (body: string) => telemetryToRich(`${head}${body}`).title;
    expect(title('PayButton')).toBe('Tapped Pay');
    expect(title('LOGIN TAB')).toBe('Opened Login');
    expect(title('ChatOpened:keerthi2')).toBe('Opened chat');
    expect(title('UPI ID Copied : abc@ybl')).toBe('Copied UPI · abc@ybl');
    expect(title('PaymentOption_gpay')).toBe('Selected gpay');
    expect(title('ChatIncomingCallPromptShown:keerthi2')).toBe('Incoming call prompt · shown');
    expect(title('ChatIncomingCallPromptAccepted:keerthi2')).toBe('Incoming call prompt · accepted');
    expect(title('ChatIncomingCallPromptDeclined:keerthi2')).toBe('Incoming call prompt · declined');
    expect(title('ChatVideoCallEnded:keerthi2:outgoing:completed:42s')).toBe('Video call ended · outgoing · completed (42s)');
    expect(title('SignInGateOpened:call2:keerthi2')).toBe('Sign-in gate · 2nd call');
    expect(title('RecoveryCallShown:no')).toBe('Recovery call (no) · ringing');
    expect(title('RecoveryCallAccepted:no')).toBe('Recovery call (no) · accepted');
    expect(title('RecoveryCallRetryTapped:no:18s')).toBe('Recovery call (no) · tapped Retry (18s)');
    expect(title('SomethingNew')).toBe('SomethingNew');
    expect(render(`${head}PayButton`)).toBe('<b>keerthi2</b><br/><br/><b>Tapped Pay</b><br/>');
  });

  test('the response does not wait for the Telegram send (it never resolves here)', async () => {
    const botsService = { sendMessageByCategory: jest.fn(() => new Promise(() => undefined)) };
    const service = Object.assign(Object.create(AppService.prototype), { botsService });
    const timeout = new Promise((resolve) => setTimeout(() => resolve('blocked'), 200));
    await expect(Promise.race([service.sendPaymentTelemetry(`${head}Payment initiated : 100`), timeout])).resolves.toEqual({ ok: true });
    expect(botsService.sendMessageByCategory).toHaveBeenCalledTimes(1);
    service.onModuleDestroy();
  });

  test('a failed or rejected send is logged, never thrown into the request', async () => {
    const warn = jest.fn();
    for (const outcome of [async () => false, async () => { throw new Error('tg down'); }]) {
      const botsService = { sendMessageByCategory: jest.fn(outcome) };
      const service = Object.assign(Object.create(AppService.prototype), { botsService, logger: { warn } });
      expect(await service.sendPaymentTelemetry(`${head}Payment failed : timeout`)).toEqual({ ok: true });
      service.onModuleDestroy();
    }
    await new Promise((resolve) => setImmediate(resolve));
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0][0]).toBe('webTelemetry: send returned falsy (message dropped)');
    expect(warn.mock.calls[1][0]).toBe('webTelemetry: send failed (message dropped): tg down');
  });

  test('an empty message is not sent', async () => {
    const botsService = { sendMessageByCategory: jest.fn() };
    const service = Object.assign(Object.create(AppService.prototype), { botsService });
    expect(await service.sendPaymentTelemetry('   ')).toEqual({ ok: false });
    expect(botsService.sendMessageByCategory).not.toHaveBeenCalled();
    service.onModuleDestroy();
  });

  test('batches multiple UI events into 1 bot call after 12s timer and clears timer on destroy', async () => {
    jest.useFakeTimers();
    const botsService = { sendMessageByCategory: jest.fn().mockResolvedValue(true) };
    const service = Object.assign(Object.create(AppService.prototype), { botsService });
    try {
      await service.sendPaymentTelemetry(`${head}PayButton`);
      await service.sendPaymentTelemetry(`${head}LOGIN TAB`);
      await service.sendPaymentTelemetry(`${head}ChatOpened:keerthi2`);
      expect(botsService.sendMessageByCategory).not.toHaveBeenCalled();

      jest.advanceTimersByTime(12_000);
      await Promise.resolve();

      expect(botsService.sendMessageByCategory).toHaveBeenCalledTimes(1);
      const [category, input] = botsService.sendMessageByCategory.mock.calls[0];
      expect(category).toBe('WEB_TELEMETRY');
      expect(input.title).toBe('Web Telemetry (3 events)');
      expect(input.quote).toContain('• [keerthi2] Tapped Pay');
      expect(input.quote).toContain('• [keerthi2] Opened Login');
      expect(input.quote).toContain('• [keerthi2] Opened chat');
      expect(input.quote.length).toBeLessThanOrEqual(3500);
      expect(input.quote).not.toContain('2409');

      // Pending timer is cleared on destroy without firing.
      await service.sendPaymentTelemetry(`${head}PayButton`);
      service.onModuleDestroy();
      jest.advanceTimersByTime(15_000);
      await Promise.resolve();
      expect(botsService.sendMessageByCategory).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test('flushes immediately when 10 UI events accumulate', async () => {
    jest.useFakeTimers();
    const botsService = { sendMessageByCategory: jest.fn().mockResolvedValue(true) };
    const service = Object.assign(Object.create(AppService.prototype), { botsService });
    try {
      for (let i = 0; i < 9; i++) {
        await service.sendPaymentTelemetry(`${head}PayButton`);
      }
      expect(botsService.sendMessageByCategory).not.toHaveBeenCalled();

      await service.sendPaymentTelemetry(`${head}LOGIN TAB`);
      await Promise.resolve();
      expect(botsService.sendMessageByCategory).toHaveBeenCalledTimes(1);
      expect(botsService.sendMessageByCategory.mock.calls[0][1].title).toBe('Web Telemetry (10 events)');
    } finally {
      service.onModuleDestroy();
      jest.useRealTimers();
    }
  });

  test('flushes immediately (0ms) for critical payment, signup, call, and retry-failure events', async () => {
    jest.useFakeTimers();
    const criticalMessages = [
      `${head}Payment initiated : 199`,
      `${head}Payment failed : network`,
      `${head}${JSON.stringify({ phoneNumber: '9876543210', phoneCountryCode: '+91' })}`,
      `${head}RecoveryCallShown:no`,
      `${head}ChatVideoCallClicked:keerthi2`,
      `${head}All 3 retries failed for order`,
    ];
    try {
      for (const msg of criticalMessages) {
        const botsService = { sendMessageByCategory: jest.fn().mockResolvedValue(true) };
        const service = Object.assign(Object.create(AppService.prototype), { botsService });
        await service.sendPaymentTelemetry(msg);
        await Promise.resolve();
        expect(botsService.sendMessageByCategory).toHaveBeenCalledTimes(1);
        service.onModuleDestroy();
      }
    } finally {
      jest.useRealTimers();
    }
  });

  test('serializes flushes (max concurrency = 1) and bounds queue to 100 items dropping oldest', async () => {
    let active = 0;
    let maxActive = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<boolean>((resolve) => { releaseFirst = () => resolve(true); });
    let callCount = 0;
    const botsService = {
      sendMessageByCategory: jest.fn(async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        try {
          if (++callCount === 1) return await firstGate;
          return true;
        } finally {
          active--;
        }
      }),
    };
    const service = Object.assign(Object.create(AppService.prototype), { botsService });

    // Start first in-flight flush immediately via critical message.
    await service.sendPaymentTelemetry(`${head}Payment initiated : first`);
    expect(botsService.sendMessageByCategory).toHaveBeenCalledTimes(1);

    // Enqueue 105 more messages while first flush is in flight -> queue capped at 100 (oldest 5 dropped).
    for (let i = 1; i <= 105; i++) {
      await service.sendPaymentTelemetry(`${head}Event_${i}`);
    }
    expect((service as any).webTelemetryQueue.length).toBe(100);
    expect((service as any).webTelemetryQueue[0]).toContain('Event_6');
    expect((service as any).webTelemetryQueue[99]).toContain('Event_105');
    // Still only 1 in-flight call.
    expect(botsService.sendMessageByCategory).toHaveBeenCalledTimes(1);

    releaseFirst();
    await (service as any).webTelemetryFlushPromise;
    expect(maxActive).toBe(1);
    // 1 initial + 10 batches of 10 = 11 calls total
    expect(botsService.sendMessageByCategory).toHaveBeenCalledTimes(11);
    service.onModuleDestroy();
  });
});
