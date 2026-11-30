/**
 * pinnedBug (design section 9.4): a test for a KNOWN bug that is red today on purpose.
 *
 * It passes only when `fn` fails with an error whose message matches `expected` (the tagged assertion of the bug).
 * It FAILS when `fn` passes (the bug is fixed: turn it into a normal test in the fixing commit) and when `fn` fails
 * with any other error (a setup error is never hidden). Plain test.failing / todo are not used: they do not tell an
 * unrelated error from the bug.
 *
 * Tag convention: every bug assertion carries `[<ID>]` in its message (see `must` below), and `expected` matches it.
 */
export const PINNED_BUG_NO_LONGER_REPRODUCES = 'PINNED BUG NO LONGER REPRODUCES';
export const PINNED_BUG_UNEXPECTED_ERROR = 'PINNED BUG FAILED WITH AN UNEXPECTED ERROR';

export async function runPinned(id: string, fn: () => unknown, expected: RegExp): Promise<void> {
    let error: unknown;
    let threw = false;
    try {
        await fn();
    } catch (e) {
        threw = true;
        error = e;
    }
    if (!threw) {
        throw new Error(`${PINNED_BUG_NO_LONGER_REPRODUCES}: ${id}. The bug assertion passes now. Make it a normal test in the commit that fixes it.`);
    }
    const message = error instanceof Error ? error.message : String(error);
    if (!expected.test(message)) {
        throw new Error(`${PINNED_BUG_UNEXPECTED_ERROR}: ${id} expected ${expected} but got: ${message.slice(0, 500)}`);
    }
}

/** Registers a jest test titled `<id> <title> [pinned bug, stage <stage>]`. */
export function pinnedBug(id: string, title: string, stage: string, fn: () => unknown, expected: RegExp, timeoutMs?: number): void {
    test(`${id} ${title} [pinned bug, flips in stage ${stage}]`, () => runPinned(id, fn, expected), timeoutMs);
}

/** Assertion with a tag the pinned-bug matcher can recognise. */
export function must(cond: unknown, tag: string, message: string): asserts cond {
    if (!cond) throw new Error(`[${tag}] ${message}`);
}
