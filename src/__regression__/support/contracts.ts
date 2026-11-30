/**
 * Repo-root `contracts/` (stage 0, design section 9.1 L3). Same bytes in CommonTgService and tg-platform.
 * jest rootDir is `src`; this file is src/__regression__/support, so the repo root is three levels up.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export const REPO_ROOT = path.resolve(__dirname, '../../..');
export const CONTRACTS_DIR = path.join(REPO_ROOT, 'contracts');
/** Sibling checkout (local and mirror layouts keep both repos side by side). Absent on CI. */
export const SIBLING_CONTRACTS_DIR = path.resolve(REPO_ROOT, '../tg-platform/contracts');

/**
 * sha256 over every file in contracts/ (sorted names; name, NUL, bytes, NUL). Both repos pin the same constant in
 * their contract test, so a change in one repo fails its gate until the other repo carries the same bytes.
 */
export function contractsSha(dir: string = CONTRACTS_DIR): string {
    const h = createHash('sha256');
    for (const name of fs.readdirSync(dir).filter((n) => !n.startsWith('.')).sort()) {
        h.update(name).update('\0').update(fs.readFileSync(path.join(dir, name))).update('\0');
    }
    return h.digest('hex');
}

export function readContract<T = any>(name: string): T {
    return JSON.parse(fs.readFileSync(path.join(CONTRACTS_DIR, name), 'utf8')) as T;
}
