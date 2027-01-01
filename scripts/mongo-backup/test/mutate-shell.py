#!/usr/bin/env python3
"""Break each shell guard on purpose and show backup-failures.sh catching it. Run on VM1:
   python3 -I test/mutate-shell.py <source dir>     (each line must say RED)"""
import os, shutil, subprocess, sys, tempfile
from concurrent.futures import ThreadPoolExecutor
SRC = os.path.abspath(sys.argv[1])
M = [  # file, guard text, broken text, ONLY filter, test that must fail, what
 ('backup.sh', '[ "$(cat "$RUN/gz.rc" 2> /dev/null)" = 0 ] || {', 'true || {', 'gzip integrity', 'gzip integrity', 'gzip -t result'),
 ('backup.sh', '[ "$out" = "ok $sha" ] || {', 'true || {', 'wrong sha', 'wrong sha', 'VM3 "ok <sha>" answer'),
 ('backup.sh', '[ -s "$GPGF.part" ] || {', 'true || {', 'file empty', 'file empty', 'empty encrypted file'),
 ('backup.sh', '|| fail "the public key file is not the pinned backup key"', '|| true', 'pinned', 'pinned', 'public key fingerprint pin'),
 ('backup.sh', 'then fail "VM3 clean-up refused: ${out:0:200}"; fi', 'then :; fi', 'mass prune', 'mass prune', 'prune refusal fails the run'),
 ('backup.sh', 'if [ -n "$SUSPECT$PGERR$VM3ERR" ]; then', 'if false; then', 'count mismatch', 'count mismatch', 'a doubtful backup skips the clean-up'),
 ('backup.sh', 'grep -qx complete "$RUN/pg.rows" || {', 'true || {', 'cut short', 'cut short', 'Postgres end marker'),
 ('backup.sh', '[ "$rows" -ge $((before - 50)) ] || {', 'true || {', 'payments missing', 'payments missing', 'Postgres payment count'),
 ('backup.sh', 'for i in 1 2 3; do', 'for i in 3; do', 'fails twice', 'fails twice', 'retries'),
 ('vm3-recv.sh', '[ "$got" = "$sha" ] || {', 'true || {', 'none', 'sha mismatch', 'vm3-recv sha mismatch'),
 ('vm3-recv.sh', '[ ! -e "$ARC/$name" ] || {', 'true || {', 'none', 'already exists', 'vm3-recv existing-file refusal'),
 ('vm3-recv.sh', '[[ ${name:-} =~ $re && ${sha:-} =~ ^[0-9a-f]{64}$ && -z ${extra:-} ]]', '[[ -n ${name:-} ]]', 'none', 'outside the regex', 'vm3-recv name regex'),
 ('vm3-recv.sh', '[ "$t" -ge 1577836800 ] && [ "$t" -le $(( $(date +%s) + 86400 )) ]', 'true', 'none', '3 days ahead', 'vm3-recv future stamp refusal'),
 ('check-fresh.sh', 'if [ "$age_s" -lt -3600 ]; then', 'if false; then', 'none', 'in the future', 'check-fresh negative age'),
 ('check-fresh.sh', '"$age_h")" || exit 2', '"$age_h")" || true', 'none', 'cannot be delivered', 'check-fresh exits non-zero when node fails'),
]
def check(m):
    f, a, b, only, must, what = m
    d = tempfile.mkdtemp(dir=os.path.dirname(SRC)); shutil.copytree(SRC, d, dirs_exist_ok=True)
    p = os.path.join(d, f); s = open(p).read(); assert s.count(a) == 1, (f, a); open(p, 'w').write(s.replace(a, b))
    # A private /dev/shm per run: the suite looks for leftover run folders there.
    r = subprocess.run(['unshare', '-m', 'sh', '-c', 'mount -t tmpfs tmpfs /dev/shm && exec bash test/backup-failures.sh "$0"', d], cwd=d, capture_output=True, text=True, env={**os.environ, 'ONLY': only})
    hit = [l for l in r.stdout.splitlines() if l.startswith('FAIL') and must in l]
    line = (f"{'RED   ' if hit and r.returncode else 'MISSED'} {what}: exit {r.returncode}; {hit[0][:120] if hit else r.stdout.strip().splitlines()[-1]}")
    shutil.rmtree(d)
    return bool(hit and r.returncode), line
with ThreadPoolExecutor(3) as ex: res = list(ex.map(check, M))
red = sum(ok for ok, _ in res)
print('\n'.join(line for _, line in res))
print(f'{red}/{len(M)} guards caught')
sys.exit(0 if red == len(M) else 1)
