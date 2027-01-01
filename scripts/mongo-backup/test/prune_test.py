#!/usr/bin/env python3
"""Retention tests. Run: python3 -I test/prune_test.py"""
import datetime, os, sys, tempfile
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
import prune

def names(days, start=datetime.datetime(2026, 12, 25, 22, 40, 5), kinds=('archive.gz.gpg', 'sha256', 'manifest.json')):
    out = []
    for i in range(days):
        s = (start - datetime.timedelta(days=i)).strftime('%Y%m%dT%H%M%SZ')
        out += [f'tgclients-{s}.{k}' for k in kinds]
    return out

ok = 0
# 1. a year of nightly sets: 7 daily + 4 weekly + 6 monthly, with overlap
keep, drop, inc, files = prune.plan(names(400))
k = sorted(keep, reverse=True)
assert len(k) <= 17 and len(k) >= 11, len(k)
assert k[0] == '20261225T224005Z'                     # newest kept
assert all(s in keep for s in sorted(keep, reverse=True)[:7])
months = {s[:6] for s in keep}; assert len(months) == 6, months
assert len(files) == 3 * len(drop); ok += 1
# 2. foreign files and wrong patterns are never touched
extra = ['notes.txt', 'tgclients-20200101T000000Z.archive.gz.gpg.part', '.tgclients-20200101T000000Z.sha256.part',
         'tgclients-2020.archive.gz.gpg', 'tgclients-20200101T000000Z.archive.gz', 'restore-test']
keep2, drop2, inc2, files2 = prune.plan(names(400) + extra)
assert not set(files2) & set(extra); ok += 1
# 3. incomplete sets (no manifest) are never deleted and never counted
old_incomplete = names(1, start=datetime.datetime(2025, 1, 1), kinds=('archive.gz.gpg',))
keep3, drop3, inc3, files3 = prune.plan(names(30) + old_incomplete)
assert not set(files3) & set(old_incomplete) and len(inc3) == 1; ok += 1
# 3b. the Postgres files of a dropped set go with it; a set without them still counts
pg = names(30, kinds=('archive.gz.gpg', 'sha256', 'manifest.json', 'postgres.sql.gz.gpg', 'postgres.telegram.json'))
_, drop3b, _, files3b = prune.plan(pg)
assert drop3b == prune.plan(names(30))[1] and len(files3b) == 5 * len(drop3b); ok += 1
# 4. one set only: kept
keep4, drop4, _, files4 = prune.plan(names(1)); assert len(keep4) == 1 and not files4; ok += 1
# 5. newest is kept even when it is not complete-older... newest complete set always kept
keep5, _, _, _ = prune.plan(names(3) + names(1, start=datetime.datetime(2026, 12, 26), kinds=('archive.gz.gpg',)))
assert '20261225T224005Z' in keep5; ok += 1
# 6. real directory run (mtime = stamp): deletes exactly the planned files and nothing else
def mk(d, ns):
    for n in ns:
        f = os.path.join(d, n); open(f, 'w').close()
        st = datetime.datetime.strptime(n[10:26], '%Y%m%dT%H%M%SZ').replace(tzinfo=datetime.timezone.utc).timestamp()
        os.utime(f, (st, st))
now = datetime.datetime(2026, 12, 25, 23, 0)
with tempfile.TemporaryDirectory() as d:
    start6 = datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None, microsecond=0)
    mk(d, names(9, start=start6))
    for n in extra[:3]: open(os.path.join(d, n), 'w').close()
    mt = {n: datetime.datetime.fromtimestamp(os.stat(os.path.join(d, n)).st_mtime, datetime.timezone.utc).replace(tzinfo=None) for n in os.listdir(d) if n.endswith('.gpg')}
    _, drop6, _, planned = prune.plan(os.listdir(d), mtimes=mt)
    assert 1 <= len(drop6) <= prune.MAX_DROP
    sys.argv = ['prune.py', d]; prune.main()
    left = set(os.listdir(d))
    assert not (set(planned) & left) and set(extra[:3]) <= left; ok += 1
# 7. forged future sets (7 days + 4 weeks + 6 months after 2027) never count: real retention unchanged
def forged_names():
    out = []
    for start, n, step in ((datetime.datetime(2028, 6, 30), 7, 1), (datetime.datetime(2028, 6, 1), 4, 7), (datetime.datetime(2028, 5, 1), 6, 31)):
        out += names(n, start=start - datetime.timedelta(days=0)) if step == 1 else [f for i in range(n) for f in names(1, start=start - datetime.timedelta(days=i * step))]
    return out
k7, d7, s7, f7 = prune.plan(names(400) + forged_names(), now=now)
k0, d0, _, _ = prune.plan(names(400), now=now)
assert set(d7) == set(d0) and not any(f[10:14] == '2028' for f in f7) and len(s7) == 17; ok += 1
# 8. forged name with a real receive time (mtime now) but a stamp 300 days back: left alone, never counts
mt8 = {n: (now if '20260301' in n else datetime.datetime.strptime(n[10:26], '%Y%m%dT%H%M%SZ')) for n in names(9) + names(1, start=datetime.datetime(2026, 3, 1, 1, 0)) if n.endswith('.gpg')}
k8, d8, s8, _ = prune.plan(names(9) + names(1, start=datetime.datetime(2026, 3, 1, 1, 0)), now=now, mtimes=mt8)
assert s8 == ['20260301T010000Z'] and '20260301T010000Z' in k8; ok += 1
# 9. the set this run made (--protect) is kept even when its stamp is a year behind
k9, d9, _, _ = prune.plan(names(30) + names(1, start=datetime.datetime(2025, 12, 26, 22, 40)), now=now, protect='20251226T224000Z')
assert '20251226T224000Z' in k9 and '20251226T224000Z' not in d9
# a second set on a day 15 days back is no period's keeper: dropped without --protect, kept with it
extra9 = names(1, start=datetime.datetime(2026, 12, 10, 10, 0))
_, d9b, _, _ = prune.plan(names(30) + extra9, now=now)
k9c, d9c, _, _ = prune.plan(names(30) + extra9, now=now, protect='20261210T100000Z')
assert '20261210T100000Z' in d9b and '20261210T100000Z' in k9c and '20261210T100000Z' not in d9c; ok += 1
# 10. safety: refuses to drop any of the 7 newest daily sets, and refuses a big deletion
_, good = prune.classify(names(60), now=now)
assert 'newest daily' in prune.safety(good, [good[0]]) and 'newest daily' in prune.safety(good, [good[6]])
assert 'one run' in prune.safety(good, good[20:30]) and prune.safety(good, good[20:22]) == ''; ok += 1
# 11. main refuses (exit 2) and deletes nothing when the plan is too big
with tempfile.TemporaryDirectory() as d:
    mk(d, names(60, start=datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None, microsecond=0)))
    before = set(os.listdir(d))
    sys.argv = ['prune.py', d]
    try: prune.main(); code = 0
    except SystemExit as e: code = e.code
    assert code == 2 and set(os.listdir(d)) == before; ok += 1
print(f'{ok}/12 passed')
