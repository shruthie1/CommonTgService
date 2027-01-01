#!/usr/bin/env python3
"""Retention for the Mongo backup sets: keep 7 daily, 4 weekly, 6 monthly.

Usage: prune.py <archives dir> [--protect <UTC stamp>] [--dry-run]

A set is the files tgclients-<UTC stamp>.{archive.gz.gpg,sha256,manifest.json,telegram.json},
plus .postgres.sql.gz.gpg and .postgres.telegram.json since 2027-01-01.
Only real complete sets (archive + manifest) count, and only they are ever deleted.
A set is real when its stamp is a valid date from 2020 up to 1 day ahead of now, and the
archive's mtime (receive time) is within 1 day of the stamp. Other sets are left alone and never
count, so forged or clock-skewed names cannot push real sets out.
Files that do not match the exact name pattern are never touched. The newest real set and the
--protect set (the one this run just made) are always kept.
Refuses (exit 2, deletes nothing) when the plan would leave fewer than min(7, existing) of the
newest real daily sets, or delete more than MAX_DROP sets in one run.
backup.sh calls this only after a fully good run.
"""
import datetime
import os
import re
import sys

PAT = re.compile(r'^tgclients-(\d{8}T\d{6}Z)\.(archive\.gz\.gpg|postgres\.sql\.gz\.gpg|sha256|manifest\.json|telegram\.json|postgres\.telegram\.json)$')
DAILY, WEEKLY, MONTHLY = 7, 4, 6
MAX_DROP = 4  # a nightly run drops 0 to 2 sets
FLOOR = datetime.datetime(2020, 1, 1)  # older is implausible
SKEW = datetime.timedelta(days=1)


def parse(stamp):
    try:
        return datetime.datetime.strptime(stamp, '%Y%m%dT%H%M%SZ')
    except ValueError:
        return None


def classify(names, now=None, mtimes=None):
    """Return (sets, good): sets = stamp -> kinds; good = real complete stamps, newest first."""
    now = now or datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)
    sets = {}
    for n in names:
        m = PAT.match(n)
        if m:
            sets.setdefault(m.group(1), set()).add(m.group(2))

    def real(s):
        d = parse(s)
        if d is None or d < FLOOR or d > now + SKEW:
            return False
        if mtimes is not None:
            mt = mtimes.get(f'tgclients-{s}.archive.gz.gpg')
            if mt is None or abs(mt - d) > SKEW:
                return False
        return True

    good = sorted((s for s, kinds in sets.items() if {'archive.gz.gpg', 'manifest.json'} <= kinds and real(s)), reverse=True)
    return sets, good


def plan(names, now=None, mtimes=None, protect=None):
    """Return (keep, drop, skipped, files). keep = every set that survives (stamps)."""
    sets, good = classify(names, now, mtimes)
    keep = set(good[:1])
    if protect:
        keep.add(protect)
    for size, key in ((DAILY, lambda d: d.date()),
                      (WEEKLY, lambda d: d.isocalendar()[:2]),
                      (MONTHLY, lambda d: (d.year, d.month))):
        seen = []
        for s in good:  # newest first: the first set of each period is that period's keeper
            k = key(parse(s))
            if k not in seen:
                seen.append(k)
                if len(seen) > size:
                    break
                keep.add(s)
    drop = [s for s in good if s not in keep]
    skipped = [s for s in sets if s not in good]
    keep |= set(skipped)
    files = sorted(f'tgclients-{s}.{k}' for s in drop for k in sets[s])
    return keep, drop, skipped, files


def safety(good, drop):
    """Return a refusal reason, or '' when the plan is safe. good = real stamps, newest first."""
    days, newest_daily = set(), []
    for s in good:
        d = parse(s).date()
        if d not in days:
            days.add(d)
            newest_daily.append(s)
            if len(newest_daily) == DAILY:
                break
    left = [s for s in newest_daily if s not in drop]
    if len(left) < len(newest_daily):
        return f'would leave {len(left)} of the {len(newest_daily)} newest daily sets'
    if len(drop) > MAX_DROP:
        return f'would delete {len(drop)} sets in one run (limit {MAX_DROP})'
    return ''


def main():
    args = sys.argv[1:]
    d = args[0]
    dry = '--dry-run' in args
    protect = args[args.index('--protect') + 1] if '--protect' in args else None
    if protect is not None and parse(protect) is None:
        print('prune refused: bad --protect stamp')
        sys.exit(2)
    names = os.listdir(d)
    mtimes = {n: datetime.datetime.fromtimestamp(os.stat(os.path.join(d, n)).st_mtime, datetime.timezone.utc).replace(tzinfo=None)
              for n in names if n.endswith('.archive.gz.gpg') and PAT.match(n)}
    keep, drop, skipped, files = plan(names, mtimes=mtimes, protect=protect)
    why = safety(classify(names, mtimes=mtimes)[1], drop)
    if why:
        print(f'prune refused: {why}; nothing deleted')
        sys.exit(2)
    for f in files:
        if not dry:
            os.remove(os.path.join(d, f))
    print(f"prune{' (dry)' if dry else ''}: keep {len(keep) - len(skipped)} sets, delete {len(drop)} sets ({len(files)} files)"
          + (f", left alone (incomplete or implausible date): {len(skipped)}" if skipped else ''))
    if dry:
        for f in files:
            print('  would delete', f)


if __name__ == '__main__':
    main()
