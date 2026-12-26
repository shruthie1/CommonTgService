/**
 * Old-main privacy hide state (owner 2026-12-26). One field on the buffer doc, `privacyHide`:
 *   - null / absent: nothing to do (hidden by tg-aut at the swap, or never asked);
 *   - { state: 'pending' }: not hidden yet; the buffer reconnect run (runHealthCheck, under the CMS lease, never on a
 *     key a live or parked process holds) retries it on its pool connection once `nextAt` has passed;
 *   - { state: 'failed' }: MAX attempts used; no more tries, one warning was sent.
 * Attempt 1 is tg-aut's POST /privacy/hide at the swap. Each later failure doubles the wait (1 h, 2 h, 4 h, 8 h, 16 h),
 * never shorter than a Telegram flood wait. A retry is claimed (attempts + 1, nextAt moved) before it connects, so a
 * run that fails before the hide still uses the attempt. The tg-aut parked responder reads and writes the same field
 * (MIRROR: tg-platform apps/tg-aut/src/jobs/old-main-hide-state.ts): one state, one cap for both.
 * A permanent error is never retried: the account is retired instead (swap: handleReplacedClient; retry: the health
 * check's own retire path).
 */
export const PRIVACY_HIDE_MAX_ATTEMPTS = 6;
export const PRIVACY_HIDE_BASE_DELAY_MS = 60 * 60 * 1000;

export interface PrivacyHideState {
  state: 'pending' | 'failed';
  attempts: number;
  nextAt: Date;
  lastError?: string;
}

/**
 * State after attempt number `attempts` failed, or as it is claimed before the attempt starts (so a run that dies
 * before the hide still counts it). `waitSeconds`: Telegram's flood wait; the next try is never before it ends.
 */
export function privacyHideAfterFailure(attempts: number, error: string, now: number, waitSeconds?: number): PrivacyHideState {
  const capped = Math.max(1, Math.floor(attempts));
  const backoff = PRIVACY_HIDE_BASE_DELAY_MS * 2 ** (capped - 1);
  const flood = typeof waitSeconds === 'number' && Number.isFinite(waitSeconds) && waitSeconds > 0 ? waitSeconds * 1000 : 0;
  return {
    state: capped >= PRIVACY_HIDE_MAX_ATTEMPTS ? 'failed' : 'pending',
    attempts: capped,
    nextAt: new Date(now + Math.max(backoff, flood)),
    lastError: String(error ?? '').split('\n')[0].replace(/\d{7,}/g, '#').slice(0, 200),
  };
}

/** Mongo filter: a pending hide whose wait has passed. */
export function privacyHideDueFilter(now: number): Record<string, unknown> {
  return { 'privacyHide.state': 'pending', 'privacyHide.nextAt': { $lte: new Date(now) } };
}

export function privacyHideDue(doc: { privacyHide?: PrivacyHideState | null } | null | undefined, now: number): boolean {
  const s = doc?.privacyHide;
  if (!s || s.state !== 'pending') return false;
  const at = new Date(s.nextAt as unknown as string).getTime();
  return Number.isFinite(at) && at <= now;
}
