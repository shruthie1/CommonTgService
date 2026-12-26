import { Logger } from '@nestjs/common';
import { Model } from 'mongoose';
import { ClientChannelPostsService, clientChannelPostIntervalMs, nextChannelPostAt, formatClientChannelPost } from './client-channel-posts.service';
import { ClientChannelSchema } from './client-channel.schema';
import { MongoTestContext, startMongo, stopMongo } from '../__tests__/api-test-helpers';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { ClientChannelsModule } from './client-channels.module';
import { ClientChannelsService } from './client-channels.service';

const DAY = 86_400_000;
describe('channel post interval', () => {
    it.each([undefined, '', ' ', 'bad', '-1', '0', 'Infinity', '1e100'])('defaults to three days for %s', (value) => {
        expect(clientChannelPostIntervalMs(value === undefined ? {} : { CLIENT_CHANNEL_POST_INTERVAL_DAYS: value })).toBe(3 * DAY);
    });
    it('uses the optional env value and keeps jitter after the minimum interval', () => {
        expect(clientChannelPostIntervalMs({ CLIENT_CHANNEL_POST_INTERVAL_DAYS: ' 5 ' })).toBe(5 * DAY);
        expect(clientChannelPostIntervalMs({ CLIENT_CHANNEL_POST_INTERVAL_DAYS: '1' })).toBe(DAY);
        expect(clientChannelPostIntervalMs({ CLIENT_CHANNEL_POST_INTERVAL_DAYS: '0.5' })).toBe(0.5 * DAY);
        const now = new Date(0);
        expect(nextChannelPostAt(now, 3 * DAY, false, () => 0).getTime()).toBe(3 * DAY);
        expect(nextChannelPostAt(now, 3 * DAY, false, () => 1).getTime()).toBe(3 * DAY + 6 * 3_600_000);
        expect(nextChannelPostAt(now, 3 * DAY, true, () => 0.5).getTime()).toBe(1.5 * DAY);
    });
    it('exports both services to the maintenance and scheduler consumers', () => {
        expect(Reflect.getMetadata(MODULE_METADATA.EXPORTS, ClientChannelsModule))
            .toEqual(expect.arrayContaining([ClientChannelsService, ClientChannelPostsService]));
    });

    it('formats short posts as Telegram HTML and escapes generated text', () => {
        expect(formatClientChannelPost('Chill & relaxed <today>?')).toBe('Chill &amp; relaxed &lt;today&gt;?');
    });

    it.each([
        ['**a _b_ c**', '<b>a <i>b</i> c</b>'],
        ['___tease___ me', '<b><i>tease</i></b> me'],
        ['Only 5* stars, you_know', 'Only 5 stars, you_know'],
        ['ping @persona_chat _now_', 'ping @persona_chat <i>now</i>'],
        ['*<script>* **x**', '<i>&lt;script&gt;</i> <b>x</b>'],
    ])('converts nested or stray Markdown %p cleanly', (input, html) => {
        expect(formatClientChannelPost(input)).toBe(html);
    });

    it('turns the model Markdown emphasis into Telegram HTML after escaping', () => {
        const html = formatClientChannelPost('**Back in my room** now <script>\n\nShall we _start_? *wink*');
        expect(html).toBe('<b>Back in my room</b> now &lt;script&gt;\n\nShall we <i>start</i>? <i>wink</i>');
        expect(html).not.toContain('<script>');
    });
});

describe('durable client channel publishing', () => {
    let mongo: MongoTestContext;
    let model: Model<any>;
    const originalKeys = process.env.GEMINI_KEY_1;
    const originalGroqKeys = process.env.GROQ_API_KEYS;
    const originalInterval = process.env.CLIENT_CHANNEL_POST_INTERVAL_DAYS;
    let requests: jest.Mock;
    let online: boolean;
    let generation: string;
    let sendFails: boolean;
    const clients = { findOne: jest.fn() };
    const bots = { getBots: jest.fn() };

    beforeAll(async () => {
        mongo = await startMongo('channel-publishing-test');
        model = mongo.connection.model('ChannelPostTest', ClientChannelSchema);
    });
    afterAll(async () => { await stopMongo(mongo); });
    beforeEach(async () => {
        await model.deleteMany({});
        process.env.GEMINI_KEY_1 = 'test-key';
        process.env.GROQ_API_KEYS = 'groq-key-1,groq-key-2';
        delete process.env.CLIENT_CHANNEL_POST_INTERVAL_DAYS;
        online = true;
        generation = 'Din kaisa gaya? 😊\n\nMann ho toh message kar dena.';
        sendFails = false;
        clients.findOne.mockResolvedValue({ name: 'Persona', username: 'persona_chat', repl: 'https://persona.test' });
        bots.getBots.mockResolvedValue([{ username: 'channel_bot', token: '123:fake', lifecycle: 'active_verified', status: 'active' }]);
        requests = jest.fn().mockImplementation(async (url: string, options: any) => {
            if (url.endsWith('/telegram-health')) return { ok: true, json: async () => ({ connected: online, status: online ? 'healthy' : 'unhealthy' }) };
            if (url.includes('generativelanguage.googleapis.com')) return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify({ message: generation }) }] } }] }) };
            if (url.includes('api.groq.com')) return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: generation } }] }) };
            if (url.endsWith('/getChatMember')) return { ok: true, json: async () => ({ ok: true, result: { status: 'administrator', can_post_messages: true } }) };
            if (url.endsWith('/sendMessage')) {
                if (sendFails) throw new Error('ambiguous network timeout');
                return { ok: true, json: async () => ({ ok: true, result: { message_id: 1234 } }) };
            }
            throw new Error('Unexpected request');
        });
        jest.spyOn(global, 'fetch').mockImplementation(requests);
    });
    afterEach(() => {
        jest.restoreAllMocks();
        if (originalKeys === undefined) delete process.env.GEMINI_KEY_1; else process.env.GEMINI_KEY_1 = originalKeys;
        if (originalGroqKeys === undefined) delete process.env.GROQ_API_KEYS; else process.env.GROQ_API_KEYS = originalGroqKeys;
        if (originalInterval === undefined) delete process.env.CLIENT_CHANNEL_POST_INTERVAL_DAYS; else process.env.CLIENT_CHANNEL_POST_INTERVAL_DAYS = originalInterval;
    });
    const service = () => new ClientChannelPostsService(model, clients as any, bots as any);
    const sends = () => requests.mock.calls.filter(([url]) => url.endsWith('/sendMessage'));
    const seed = (extra = {}) => model.create({ clientId: 'persona1', channelId: '-100123', username: 'channel_persona',
        status: 'active', source: 'new', createdAt: new Date(), admins: ['channel_bot'], nextPostAt: new Date(Date.now() - 1000), ...extra });
    const observePostDiagnostics = (publisher: ClientChannelPostsService) => {
        const entries: Array<Record<string, any>> = [];
        for (const method of ['log', 'warn'] as const) jest.spyOn((publisher as any).logger, method).mockImplementation((message: unknown) => {
            if (typeof message === 'string' && message.startsWith('{"event":"client-channel-post-ai-')) entries.push(JSON.parse(message));
        });
        return entries;
    };

    it.each(['http_error', 'timeout', 'network_error', 'decode_error', 'invalid_output'])(
        'logs scheduled-post %s metadata and still publishes through the next model', async (failure) => {
            await seed();
            const publisher = service();
            const entries = observePostDiagnostics(publisher);
            const implementation = requests.getMockImplementation();
            const errorBody = jest.fn(async () => ({ error: { message: 'SENSITIVE_PROVIDER_BODY' } }));
            requests.mockImplementation(async (url, options) => {
                if (!url.includes('gemma-4-26b-a4b-it')) return implementation(url, options);
                if (failure === 'http_error') return { ok: false, status: 429, headers: { get: () => '120' }, json: errorBody };
                if (failure === 'timeout') throw Object.assign(new Error('test-key SENSITIVE_PROVIDER_BODY'), { name: 'TimeoutError' });
                if (failure === 'network_error') throw new Error('test-key SENSITIVE_PROVIDER_BODY');
                if (failure === 'decode_error') return { ok: true, status: 200, json: async () => { throw new SyntaxError('SENSITIVE_PROVIDER_BODY'); } };
                return { ok: true, status: 200, json: async () => ({ candidates: [] }) };
            });
            await publisher.runDuePosts();
            expect(entries[0]).toMatchObject({ event: 'client-channel-post-ai-attempt', clientId: 'persona1', kind: 'availability',
                provider: 'gemini', model: 'gemma-4-26b-a4b-it', attempt: 1, result: failure,
                status: failure === 'http_error' ? 429 : ['decode_error', 'invalid_output'].includes(failure) ? 200 : null,
                timeoutMs: 10_000, durationMs: expect.any(Number), budgetRemainingMs: expect.any(Number) });
            expect(entries[1]).toMatchObject({ model: 'gemma-4-31b-it', attempt: 2, status: 200, result: 'success' });
            expect(entries).toHaveLength(2);
            expect(errorBody).not.toHaveBeenCalled();
            expect(JSON.stringify(entries)).not.toMatch(/test-key|groq-key|SENSITIVE_PROVIDER_BODY/);
            expect(JSON.stringify(entries)).not.toContain(generation);
            expect(sends()).toHaveLength(1);
            expect((await model.findOne({ clientId: 'persona1' })).lastPublishedMessageId).toBe(1234);
        });

    it('logs exhausted generation time without starting another request, then preserves the posting backoff', async () => {
        await seed();
        const publisher = service();
        const entries = observePostDiagnostics(publisher);
        const implementation = requests.getMockImplementation();
        const now = Date.now();
        const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
        requests.mockImplementation(async (url, options) => {
            if (!url.includes('generativelanguage')) return implementation(url, options);
            clock.mockReturnValue(now + 60_001);
            throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
        });
        await publisher.runDuePosts();
        expect(entries[0]).toMatchObject({ result: 'timeout', budgetRemainingMs: 0 });
        expect(entries[1]).toMatchObject({ event: 'client-channel-post-ai-failed', attempts: 1, result: 'request_failed', budgetExhausted: true });
        expect(requests.mock.calls.filter(([url]) => url.includes('generativelanguage'))).toHaveLength(1);
        expect(sends()).toHaveLength(0);
        expect((await model.findOne({ clientId: 'persona1' })).nextPostAt.getTime()).toBeGreaterThan(Date.now());
        await publisher.runDuePosts();
        expect(entries).toHaveLength(2);
    });

    it('logs the failed model chain once and does not make another attempt during cooldown', async () => {
        await seed();
        const publisher = service();
        const entries = observePostDiagnostics(publisher);
        const implementation = requests.getMockImplementation();
        requests.mockImplementation(async (url, options) => url.includes('generativelanguage') || url.includes('api.groq.com')
            ? { ok: false, status: 503, headers: { get: () => '120' } } : implementation(url, options));
        await publisher.runDuePosts();
        expect(entries.filter((e) => e.event === 'client-channel-post-ai-attempt')).toHaveLength(6);
        expect(entries[6]).toMatchObject({ event: 'client-channel-post-ai-failed', attempts: 6, retryAfterMs: 120_000, budgetExhausted: false });
        expect(sends()).toHaveLength(0);
        await publisher.runDuePosts();
        expect(entries).toHaveLength(7);
    });

    it('does not emit scheduled-post diagnostics for transport callers without publishing context', async () => {
        const publisher = service();
        const entries = observePostDiagnostics(publisher);
        expect(await (publisher as any).generateText({ gemini: ['test-key'], groq: [] }, 'Neutral test prompt', 10_000)).toBe(generation);
        expect(entries).toHaveLength(0);
        expect(sends()).toHaveLength(0);
    });

    it('a logging failure does not interrupt model fallback or successful publishing', async () => {
        await seed();
        const publisher = service();
        jest.spyOn((publisher as any).logger, 'warn').mockImplementation(() => { throw new Error('logging unavailable'); });
        jest.spyOn((publisher as any).logger, 'log').mockImplementation((message: unknown) => {
            if (typeof message === 'string' && message.startsWith('{')) throw new Error('logging unavailable');
        });
        const implementation = requests.getMockImplementation();
        requests.mockImplementation(async (url, options) => url.includes('gemma-4-26b-a4b-it')
            ? { ok: false, status: 503, headers: { get: () => null } } : implementation(url, options));
        await publisher.runDuePosts();
        expect(requests.mock.calls.filter(([url]) => url.includes('generativelanguage'))).toHaveLength(2);
        expect(sends()).toHaveLength(1);
        expect((await model.findOne({ clientId: 'persona1' })).lastPublishedMessageId).toBe(1234);
    });

    it('initializes an old document without posting immediately, and proceeds to the next due channel', async () => {
        await seed({ clientId: 'legacy', nextPostAt: null });
        await model.updateOne({ clientId: 'legacy' }, { $unset: { nextPostAt: 1 } });
        await seed();
        await service().runDuePosts();
        const old = await model.findOne({ clientId: 'legacy' }).lean();
        expect(old.nextPostAt.getTime()).toBeGreaterThanOrEqual(Date.now() - 1000);
        expect(old.nextPostAt.getTime()).toBeLessThanOrEqual(Date.now() + 3 * DAY);
        expect(sends()).toHaveLength(1);
    });

    it('publishes once across concurrent CMS workers and preserves its cooldown on restart', async () => {
        await seed();
        await Promise.all([service().runDuePosts(), service().runDuePosts()]);
        await service().runDuePosts();
        expect(sends()).toHaveLength(1);
        const row = await model.findOne({ clientId: 'persona1' }).lean();
        expect(row.lastPublishedMessageId).toBe(1234);
        expect(row.nextPostAt.getTime() - row.lastPostAttemptAt.getTime()).toBeGreaterThanOrEqual(3 * DAY);
        expect(row.lastPostKind).toBe('availability');
        expect(JSON.parse(sends()[0][1].body)).toMatchObject({ parse_mode: 'HTML' });
        expect(JSON.parse(sends()[0][1].body).text).not.toContain('t.me/');
    });

    it('uses the configured interval with no required env default', async () => {
        process.env.CLIENT_CHANNEL_POST_INTERVAL_DAYS = '5';
        await seed();
        await service().runDuePosts();
        const row = await model.findOne({ clientId: 'persona1' }).lean();
        expect(row.nextPostAt.getTime() - row.lastPostAttemptAt.getTime()).toBeGreaterThanOrEqual(5 * DAY);
    });

    it('falls back to engagement when offline and alternates after an availability post', async () => {
        online = false;
        await seed();
        await service().runDuePosts();
        expect((await model.findOne({ clientId: 'persona1' })).lastPostKind).toBe('engagement');
        await model.updateOne({ clientId: 'persona1' }, { $set: { lastPostKind: 'availability', lastPostText: 'Previous', nextPostAt: new Date(0) } });
        online = true;
        await service().runDuePosts();
        expect((await model.findOne({ clientId: 'persona1' })).lastPostKind).toBe('engagement');
    });

    it('does not retry an ambiguous send after a new worker starts', async () => {
        await seed();
        sendFails = true;
        await service().runDuePosts();
        await service().runDuePosts();
        expect(sends()).toHaveLength(1);
        expect((await model.findOne({ clientId: 'persona1' })).lastPublishedAt).toBeNull();
    });

    it('rechecks availability after generation before consuming a slot', async () => {
        await seed();
        const implementation = requests.getMockImplementation();
        requests.mockImplementation(async (url, options) => {
            const result = await implementation(url, options);
            if (url.includes('generativelanguage.googleapis.com')) online = false;
            return result;
        });
        await service().runDuePosts();
        expect(sends()).toHaveLength(0);
        expect((await model.findOne({ clientId: 'persona1' })).lastPostAttemptAt).toBeNull();
        // Next poll can still produce an engagement post for the offline service.
        await service().runDuePosts();
        expect(sends()).toHaveLength(1);
        expect((await model.findOne({ clientId: 'persona1' })).lastPostKind).toBe('engagement');
    });

    it('does not publish if the channel is retired while AI generation is running', async () => {
        await seed();
        const implementation = requests.getMockImplementation();
        requests.mockImplementation(async (url, options) => {
            if (url.includes('generativelanguage.googleapis.com')) await model.updateOne({ clientId: 'persona1' }, { $set: { status: 'retired' } });
            return implementation(url, options);
        });
        await service().runDuePosts();
        expect(sends()).toHaveLength(0);
    });

    it('respects current Telegram posting permission even for a recorded bot admin', async () => {
        await seed();
        const implementation = requests.getMockImplementation();
        requests.mockImplementation(async (url, options) => url.endsWith('/getChatMember')
            ? { ok: true, json: async () => ({ ok: true, result: { status: 'administrator', can_post_messages: false } }) }
            : implementation(url, options));
        await service().runDuePosts();
        expect(sends()).toHaveLength(0);
        expect(requests.mock.calls.some(([url]) => url.includes('generativelanguage.googleapis.com'))).toBe(false);
    });

    it('honors a Telegram rate-limit wait beyond the posting interval without sending again', async () => {
        await seed();
        const implementation = requests.getMockImplementation();
        requests.mockImplementation(async (url, options) => url.endsWith('/sendMessage')
            ? { ok: false, json: async () => ({ ok: false, parameters: { retry_after: 7 * DAY / 1000 } }) }
            : implementation(url, options));
        await service().runDuePosts();
        await service().runDuePosts();
        expect(sends()).toHaveLength(1);
        expect((await model.findOne({ clientId: 'persona1' })).nextPostAt.getTime())
            .toBeGreaterThanOrEqual(Date.now() + 7 * DAY - 1000);
    });

    it.each(['missing key', 'no admin', 'empty content', 'retired', 'future'])('skips %s and releases the publisher guard', async (reason) => {
        await seed({ ...(reason === 'retired' ? { status: 'retired' } : {}), ...(reason === 'future' ? { nextPostAt: new Date(Date.now() + DAY) } : {}) });
        if (reason === 'missing key') { delete process.env.GEMINI_KEY_1; delete process.env.GROQ_API_KEYS; }
        if (reason === 'no admin') bots.getBots.mockResolvedValue([]);
        if (reason === 'empty content') generation = '  ';
        const publisher = service();
        await publisher.runDuePosts();
        expect(sends()).toHaveLength(0);
        expect((publisher as any).running).toBe(false);
    });

    it.each(['One\nTwo\nThree', 'One\n\nTwo\n\nThree', `${'x'.repeat(130)}\nShort`, 'Call me @persona_chat 😉\n\nhttps://t.me/x?'])(
        'posts any non-empty reply as-is, with no line, length, link or handle checks: %p', async (body) => {
            await seed();
            generation = body;
            await service().runDuePosts();
            expect(JSON.parse(sends()[0][1].body).text).toBe(body.replace(/&/g, '&amp;'));
        });

    it('unwraps a JSON {"message"} reply sent as text with code fences, then posts it', async () => {
        await seed();
        const implementation = requests.getMockImplementation();
        requests.mockImplementation(async (url, options) => url.includes('gemma-4-26b-a4b-it')
            ? { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: '```json\n{"message": "Hi *love*\\n\\nReady?"}\n```' }] } }] }) }
            : implementation(url, options));
        await service().runDuePosts();
        expect(JSON.parse(sends()[0][1].body).text).toBe('Hi <i>love</i>\n\nReady?');
    });

    it('treats an empty reply as a failure and uses the next model', async () => {
        await seed();
        const implementation = requests.getMockImplementation();
        requests.mockImplementation(async (url, options) => url.includes('gemma-4-26b-a4b-it')
            ? { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: '<think>x</think>```json\n{"message": " "}\n```' }] } }] }) }
            : implementation(url, options));
        await service().runDuePosts();
        expect(requests.mock.calls.some(([url]) => url.includes('gemma-4-31b-it:generateContent'))).toBe(true);
        expect(JSON.parse(sends()[0][1].body).text).toBe('Din kaisa gaya? 😊\n\nMann ho toh message kar dena.');
    });

    it('generates the post with Gemma on the Gemini API, the promotion-text provider', async () => {
        await seed();
        await service().runDuePosts();
        const calls = requests.mock.calls.filter(([url]) => url.includes('generativelanguage.googleapis.com'));
        expect(calls).toHaveLength(1);
        const [url, options] = calls[0];
        expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemma-4-26b-a4b-it:generateContent');
        expect(options.headers['x-goog-api-key']).toBe('test-key');
        const body = JSON.parse(options.body);
        expect(body.generationConfig).toMatchObject({ responseMimeType: 'application/json', temperature: 1, maxOutputTokens: 200 });
        expect(body.contents[0].parts[0].text).toContain('Write one Telegram channel post body from a flirty Indian girl');
        expect(body.contents[0].parts[0].text).toContain('"persona":"Persona"');
        expect(sends()).toHaveLength(1);
        expect(JSON.parse(sends()[0][1].body).text).toContain('Din kaisa gaya? 😊\n\nMann ho toh message kar dena.');
    });

    it('tries the second Gemma model when the first is overloaded, then backs off when every model fails', async () => {
        await seed();
        const implementation = requests.getMockImplementation();
        let failing = 1;
        requests.mockImplementation(async (url, options) => url.includes('gemma-4-26b-a4b-it') || (failing > 1 && (url.includes('generativelanguage') || url.includes('api.groq.com')))
            ? { ok: false, status: 503, headers: { get: () => null }, json: async () => ({}) }
            : implementation(url, options));
        await service().runDuePosts();
        expect(requests.mock.calls.some(([url]) => url.includes('gemma-4-31b-it:generateContent'))).toBe(true);
        expect(sends()).toHaveLength(1);

        await model.updateOne({ clientId: 'persona1' }, { $set: { nextPostAt: new Date(Date.now() - 1000) } });
        failing = 2;
        await service().runDuePosts();
        expect(sends()).toHaveLength(1);
        expect((await model.findOne({ clientId: 'persona1' })).nextPostAt.getTime()).toBeGreaterThanOrEqual(Date.now() + 3_600_000 - 5000);
    });

    it('accepts two lines with one blank line and Markdown, and stores them as "line1\\n\\nline2"', async () => {
        await seed();
        generation = 'Back in my room now, **missing you** 😉\n\nShall we start? 💋';
        await service().runDuePosts();
        expect(sends()).toHaveLength(1);
        expect(JSON.parse(sends()[0][1].body).text).toBe('Back in my room now, <b>missing you</b> 😉\n\nShall we start? 💋');
        expect((await model.findOne({ clientId: 'persona1' })).lastPostText).toBe('Back in my room now, **missing you** 😉\n\nShall we start? 💋');
    });

    it('sends only the generated body: no heading and no t.me link', async () => {
        await seed();
        await service().runDuePosts();
        const text = JSON.parse(sends()[0][1].body).text;
        expect(text).toBe('Din kaisa gaya? 😊\n\nMann ho toh message kar dena.');
        expect(text).not.toMatch(/Thodi gupshup|Aaj ka mood|Message karo|t\.me\//);
    });

    it('falls through to Gemini 3.1 Flash Lite when both Gemma models are overloaded, and uses its reply', async () => {
        await seed();
        const implementation = requests.getMockImplementation();
        requests.mockImplementation(async (url, options) => /gemma-4-(26b-a4b|31b)-it:generateContent/.test(url)
            ? { ok: false, status: 503, headers: { get: () => null }, json: async () => ({}) }
            : implementation(url, options));
        await service().runDuePosts();
        const models = requests.mock.calls.map(([url]) => url).filter((url) => url.includes('generativelanguage'))
            .map((url) => url.replace(/^.*\/models\/([^:]+):generateContent$/, '$1'));
        expect(models).toEqual(['gemma-4-26b-a4b-it', 'gemma-4-31b-it', 'gemini-3.1-flash-lite']);
        expect(sends()).toHaveLength(1);
        expect(JSON.parse(sends()[0][1].body).text).toBe('Din kaisa gaya? 😊\n\nMann ho toh message kar dena.');
    });

    const overloaded = { ok: false, status: 503, headers: { get: () => null }, json: async () => ({}) };
    const groqCalls = () => requests.mock.calls.filter(([url]) => url.includes('api.groq.com')).map(([, options]) => JSON.parse(options.body));

    it('uses Groq gpt-oss when every Google model is overloaded', async () => {
        await seed();
        const implementation = requests.getMockImplementation();
        requests.mockImplementation(async (url, options) => url.includes('generativelanguage') ? overloaded : implementation(url, options));
        await service().runDuePosts();
        expect(requests.mock.calls.filter(([url]) => url.includes('generativelanguage')).map(([url]) => url.replace(/^.*\/models\/([^:]+):.*$/, '$1')))
            .toEqual(['gemma-4-26b-a4b-it', 'gemma-4-31b-it', 'gemini-3.1-flash-lite', 'gemini-3.5-flash-lite']);
        expect(groqCalls()).toEqual([expect.objectContaining({ model: 'openai/gpt-oss-120b', reasoning_effort: 'low', max_tokens: 800 })]);
        expect(requests.mock.calls.find(([url]) => url.includes('api.groq.com'))[1].headers.Authorization).toBe('Bearer groq-key-1');
        expect(sends()).toHaveLength(1);
        expect((await model.findOne({ clientId: 'persona1' })).lastPostText).toBe('Din kaisa gaya? 😊\n\nMann ho toh message kar dena.');
    });

    it.each([['overloaded', overloaded], ['an empty post', { ok: true, json: async () => ({ choices: [{ message: { content: '<think>plan</think>' } }] }) }]])(
        'uses Groq qwen with hidden reasoning when gpt-oss returns %s', async (_label, gptOss) => {
            await seed();
            const implementation = requests.getMockImplementation();
            requests.mockImplementation(async (url, options) => {
                if (url.includes('generativelanguage')) return overloaded;
                if (url.includes('api.groq.com') && JSON.parse(options.body).model === 'openai/gpt-oss-120b') return gptOss;
                if (url.includes('api.groq.com')) return { ok: true, json: async () => ({ choices: [{ message: { content: '<think>plan</think>Back in my room now 🌙\n\nShall we start? 😉' } }] }) };
                return implementation(url, options);
            });
            await service().runDuePosts();
            expect(groqCalls().map((body) => body.model)).toEqual(['openai/gpt-oss-120b', 'qwen/qwen3.8-27b']);
            expect(groqCalls()[1]).toMatchObject({ reasoning_format: 'hidden', max_tokens: 800 });
            expect(sends()).toHaveLength(1);
            expect(JSON.parse(sends()[0][1].body).text).toBe('Back in my room now 🌙\n\nShall we start? 😉');
        });

    it('formats the live probe reply with ***_x_*** as bold italic and no leftover markers', async () => {
        await seed();
        generation = 'Back in my room, *now*. \n\nShall we ***_boldly_*** play? 😉✨';
        await service().runDuePosts();
        expect(JSON.parse(sends()[0][1].body).text).toBe('Back in my room, <i>now</i>.\n\nShall we <b><i>boldly</i></b> play? 😉✨');
    });

    it('a bad channel does not stop the next channel from posting', async () => {
        await seed({ clientId: 'broken' });
        await seed();
        clients.findOne.mockRejectedValueOnce(new Error('missing client'));
        await service().runDuePosts();
        expect(sends()).toHaveLength(1);
    });

    it('strips an optional model-supplied Team prefix without adding a sender label', async () => {
        generation = 'Team: Koi sawaal hai?';
        expect(await service().generateTeamReply('Post', 'client')).toBe('Koi sawaal hai?');
    });

    it.each(['x'.repeat(141), 'First\nSecond', 'https://unapproved.test', '@someone', '**bold**', '<i>text</i>'])(
        'preserves custom generated comment text without imposing formatting restrictions: %s', async (body) => {
            generation = body;
            expect(await service().generateTeamReply('Post', 'client')).toBe(body);
            expect(sends()).toHaveLength(0);
        },
    );

    it('skips without AI keys or post text, with no fixed-text fallback', async () => {
        expect(await service().generateTeamReply(' ', 'client')).toBeNull();
        const keys = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith('GEMINI_KEY_') || name === 'GROQ_API_KEYS'));
        try {
            for (const name of Object.keys(keys)) delete process.env[name];
            expect(await service().generateTeamReply('Post', 'client')).toBeNull();
            expect(requests).not.toHaveBeenCalled();
        } finally { Object.assign(process.env, keys); }
    });

    it('gives the comment prompt the persona name of the client that owns the channel, and logs it', async () => {
        const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
        await service().generateTeamReply('Post', 'persona1');
        expect(clients.findOne).toHaveBeenCalledWith('persona1', false);
        const ai = requests.mock.calls.find(([url]) => url.includes('generativelanguage.googleapis.com'));
        expect(ai[1].body).toContain('\\"persona\\":\\"Persona\\"');
        expect(log).toHaveBeenCalledWith('client-channel kind=comment_context client=persona1 persona=Persona');
        log.mockRestore();
    });

    it.each([null, {}, { name: ' ' }])('skips the comment and logs why when the client has no name: %p', async (client) => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
        clients.findOne.mockResolvedValue(client);
        expect(await service().generateTeamReply('Post', 'persona1')).toBeNull();
        expect(requests).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith('client-channel kind=comment_skipped client=persona1 reason=no_persona_name');
        warn.mockRestore();
    });

    it('stops team generation at its total budget instead of starting another slow model', async () => {
        const now = jest.spyOn(Date, 'now').mockReturnValue(0);
        requests.mockImplementation(async () => {
            now.mockReturnValue(10_001);
            return { ok: false, headers: { get: () => null } };
        });
        await expect(service().generateTeamReply('Post', 'client')).rejects.toThrow('Channel post request failed');
        expect(requests).toHaveBeenCalledTimes(1);
        expect(sends()).toHaveLength(0);
    });
});
