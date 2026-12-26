import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import { gunzipSync, gzipSync } from 'zlib';
import * as mongoose from 'mongoose';

/**
 * userData retention archive (owner 2026-12-25). One gzip file per run: one canonical EJSON document per line
 * (`relaxed: false`, so Int32 / Double / Long / Decimal128 / ObjectId / Date keep their BSON types when the rows are
 * read with `promoteValues: false`). The sha256 is over the uncompressed bytes. Restore: scripts/restore-userdata-archive.cjs.
 * The files hold personal data: mode 0600 in a 0700 folder, never overwritten, never deleted by code.
 */
const { EJSON } = mongoose.mongo.BSON;

export interface ArchiveResult {
    file: string;
    count: number;
    sha256: string;
    /** Compressed bytes on disk. */
    bytes: number;
}

/** The uncompressed archive bytes: one canonical EJSON line per document. */
export function encodeArchive(docs: readonly Record<string, unknown>[]): Buffer {
    return Buffer.from(docs.map((d) => EJSON.stringify(d, { relaxed: false })).join('\n') + (docs.length ? '\n' : ''), 'utf8');
}

/** Documents of an archive file's uncompressed bytes (types restored from canonical EJSON). */
export function decodeArchive(raw: Buffer): Record<string, unknown>[] {
    return raw
        .toString('utf8')
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => EJSON.parse(line, { relaxed: false }) as Record<string, unknown>);
}

export function sha256Of(raw: Buffer): string {
    return createHash('sha256').update(raw).digest('hex');
}

/** Read a whole archive file back: documents plus the sha256 of its uncompressed bytes. */
export async function readArchive(file: string): Promise<{ docs: Record<string, unknown>[]; sha256: string }> {
    const raw = gunzipSync(await fs.readFile(file));
    return { docs: decodeArchive(raw), sha256: sha256Of(raw) };
}

/**
 * Archive file name of a run: UTC time + pid, so two runs never share a name (`wx` refuses an existing file anyway).
 * `part` (1-based) names each file of a run that archives in parts.
 */
export function archiveFileName(now: number, part?: number): string {
    return `userData-${new Date(now).toISOString().replace(/[:.]/g, '-')}-${process.pid}${part ? `-p${part}` : ''}.ejson.gz`;
}

export interface FreeSpaceCheck {
    /** Free bytes for this user in `dir`. */
    freeBytes(dir: string): Promise<number>;
}

export const statfsFreeSpace: FreeSpaceCheck = {
    async freeBytes(dir: string): Promise<number> {
        const s = await fs.statfs(dir);
        return Number(s.bavail) * Number(s.bsize);
    },
};

/**
 * Write `docs` to a new file in `dir`, fsync it (and the folder), read it back and verify the count, the sha256 and the
 * `_id` order. Throws on any failure (the caller then deletes nothing). Refuses to start when the disk would keep less
 * than `minFreeBytes` free after the write.
 */
export async function writeVerifiedArchive(
    dir: string,
    docs: readonly Record<string, unknown>[],
    now: number,
    minFreeBytes: number,
    space: FreeSpaceCheck = statfsFreeSpace,
    onOpen?: (file: string, sha256: string) => void,
    part?: number,
): Promise<ArchiveResult> {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const raw = encodeArchive(docs);
    const sha256 = sha256Of(raw);
    const gz = gzipSync(raw);
    const free = await space.freeBytes(dir);
    if (!(free - gz.length >= minFreeBytes)) {
        throw new Error(`archive refused: ${free} bytes free, archive ${gz.length} bytes, minimum free ${minFreeBytes}`);
    }
    const file = path.join(dir, archiveFileName(now, part));
    const handle = await fs.open(file, 'wx', 0o600);
    // Named as soon as it exists, so a run killed mid-write still leaves its file name in the log.
    onOpen?.(file, sha256);
    try {
        await handle.writeFile(gz);
        await handle.sync();
    } finally {
        await handle.close();
    }
    await fs.chmod(file, 0o600);
    const dirHandle = await fs.open(dir, 'r');
    try {
        await dirHandle.sync();
    } finally {
        await dirHandle.close();
    }

    const back = await readArchive(file);
    if (back.docs.length !== docs.length) throw new Error(`archive verify failed: count ${back.docs.length} != ${docs.length}`);
    if (back.sha256 !== sha256) throw new Error('archive verify failed: checksum mismatch');
    for (let i = 0; i < docs.length; i++) {
        if (String(back.docs[i]._id) !== String(docs[i]._id)) throw new Error(`archive verify failed: _id mismatch at line ${i + 1}`);
    }
    return { file, count: docs.length, sha256, bytes: gz.length };
}
