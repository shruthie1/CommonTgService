import { WebChatUserSchema } from '../schemas/web-chat-user.schema';

// identity 2026-12-29: tg-aut writes these on the server row; the strict CMS schema must keep them (optional, no default).
describe('WebChatUser schema: linked Telegram chat fields', () => {
  it('declares telegramChatId, telegramLinkedAt, transcriptGrantedAt as optional paths with no default', () => {
    for (const path of ['telegramChatId', 'telegramLinkedAt', 'transcriptGrantedAt', 'claimedChatId', 'claimedChatIdAt']) {
      const p: any = WebChatUserSchema.path(path);
      expect(p).toBeDefined();
      expect(p.isRequired).toBeFalsy();
      expect(p.defaultValue).toBeUndefined();
    }
    expect((WebChatUserSchema.path('telegramChatId') as any).instance).toBe('String');
    expect((WebChatUserSchema.path('telegramLinkedAt') as any).instance).toBe('Date');
    expect((WebChatUserSchema.path('claimedChatId') as any).instance).toBe('String');
    expect((WebChatUserSchema.path('claimedChatIdAt') as any).instance).toBe('Date');
  });
});
