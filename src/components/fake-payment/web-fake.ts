/**
 * Web chat fake rule, shared by the fake-payment status and the monitor UPI table.
 *
 * Web chats (chatId `web_*`) have no userData rows. Their mark lives on webChatUsers: a row with `blocked: true`
 * (operator mark or payment-check block) makes the web chat fake, the same way userData.fakePaymentAt does for a
 * Telegram chat.
 */
export const WEB_CHAT_ID_RE = /^web_[A-Za-z0-9_]{1,64}$/;
export const WEB_CHAT_USERS = 'webChatUsers';

export function isWebChatId(chatId: string): boolean {
    return WEB_CHAT_ID_RE.test(chatId);
}

export function isWebChatFake(doc: { blocked?: unknown; [key: string]: unknown } | null | undefined): boolean {
    return doc?.blocked === true;
}

/** webChatUsers filter for the fake rows among these web chat ids. */
export function webFakeFilter(webChatIds: string[]): { webChatId: { $in: string[] }; blocked: true } {
    return { webChatId: { $in: webChatIds }, blocked: true };
}
