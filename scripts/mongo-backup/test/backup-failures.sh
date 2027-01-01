#!/usr/bin/env bash
# Failure-path tests for backup.sh. Run on VM1 (needs GNU tools, flock, /dev/shm, gpg, python3):
#   bash test/backup-failures.sh <source dir>
# No network: mongodump, the Mongo/alert helper, the Telegram uploader and ssh to VM3 are stubs.
# "VM3" is a local folder served by the real vm3-recv.sh. Alerts go to a file.
set -uo pipefail
SRC=$(cd "${1:?source dir}" && pwd)
T=$(mktemp -d /root/tg-archives/mongo-full/test-XXXXXX)
trap 'rm -rf "$T"' EXIT
PASS=0 FAILN=0
ok() { PASS=$((PASS + 1)); echo "PASS $1"; }
bad() { FAILN=$((FAILN + 1)); echo "FAIL $1"; }
want() { [ -z "${ONLY:-}" ] || [[ $1 == *"$ONLY"* ]]; } # ONLY=<text>: run only the backup cases whose name has it

mkdir -p "$T/stub" "$T/tools"
# --- stubs ---------------------------------------------------------------
cat > "$T/tools/mongodump" << 'EOF'
#!/usr/bin/env bash
[ "${1:-}" = --version ] && { echo "mongodump version: stub"; exit 0; }
echo x >> "$BASE/calls.dump"
[ "$(wc -l < "$BASE/calls.dump")" -le "${FLAKY_DUMP:-0}" ] && { echo "Failed: connection reset" >&2; exit 1; }
grep -q '^uri: ' "${1#--config=}" || exit 9
for c in users:1000 userData:500 bots:3; do echo "2026-12-25T00:00:00.000+0000	writing \`tgclients.${c%%:*}\` to \`archive on stdout\`" >&2; done
head -c 3000000 /dev/urandom
[ "${FAKE_DUMP:-ok}" = failmid ] && { echo "Failed: connection reset" >&2; exit 1; }
[ "${FAKE_DUMP:-ok}" = slow ] && sleep 30
head -c 2000000 /dev/urandom
for c in users:1000 userData:500 bots:3; do echo "2026-12-25T00:00:01.000+0000	done dumping \`tgclients.${c%%:*}\` (${c#*:} documents)" >&2; done
EOF
cat > "$T/tools/psql" << 'EOF'
#!/usr/bin/env bash
echo x >> "$BASE/calls.pg"
[ "$(wc -l < "$BASE/calls.pg")" -le "${FLAKY_PG:-0}" ] && { echo "connection timed out" >&2; exit 2; }
grep -q '^password=' "$PGSERVICEFILE" && echo 100
EOF
cat > "$T/tools/pg_dump" << 'EOF'
#!/usr/bin/env bash
[[ " $* " == *pgpass* ]] && { echo "password on argv" >&2; exit 9; }
printf 'COPY public.payment_event (id, note) FROM stdin;\n'
seq "${FAKE_PGROWS:-100}" | sed 's/$/\tx/'
printf '\\.\n\nCOPY public.daily_client (id) FROM stdin;\n1\n2\n\\.\n'
[ "${FAKE_PG:-ok}" = fail ] && { echo "server closed the connection" >&2; exit 1; }
[ "${FAKE_PG:-ok}" = short ] || printf '\n--\n-- PostgreSQL database dump complete\n--\n'
EOF
cat > "$T/stub/gpg" << 'EOF'
#!/usr/bin/env bash
if [ "${FAKE_GPG:-ok}" = fail ] && [[ " $* " == *" --encrypt "* ]]; then head -c 100000 > /dev/null; echo "gpg: encryption failed: stub" >&2; exit 2; fi
if [ "${FAKE_GPG:-ok}" = empty ] && [[ " $* " == *" --encrypt "* ]]; then cat > /dev/null; exit 0; fi
exec /usr/bin/gpg "$@"
EOF
cat > "$T/stub/ssh" << 'EOF'
#!/usr/bin/env bash
echo x >> "$BASE/calls.ssh"; calls=$(wc -l < "$BASE/calls.ssh")
[ "$calls" -le "${FLAKY_SSH:-0}" ] && { cat > /dev/null; echo "ssh: connection timed out" >&2; exit 255; }
[ "${FAKE_SSH:-ok}" = down ] && { echo "ssh: connect to host 187.127.137.85 port 22: Connection refused" >&2; exit 255; }
[ "${FAKE_SSH:-ok}" = badok ] && { cat > /dev/null; echo "ok 0000000000000000000000000000000000000000000000000000000000000000"; exit 0; }
while [ $# -gt 0 ]; do case $1 in -i|-o) shift 2 ;; root@*) shift; break ;; *) shift ;; esac; done
if [ "${FAKE_SSH:-ok}" = lostreply ] && [ "$calls" = 1 ]; then SSH_ORIGINAL_COMMAND="$*" bash "$TESTROOT/vm3/vm3-recv.sh" > /dev/null; exit 255; fi
SSH_ORIGINAL_COMMAND="$*" exec bash "$TESTROOT/vm3/vm3-recv.sh"
EOF
cat > "$T/stub-bk.cjs" << 'EOF'
const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const [cmd, a] = process.argv.slice(2);
const BASE = process.env.BASE;
fs.appendFileSync(path.join(BASE, 'calls.' + cmd), 'x\n');
if (fs.readFileSync(path.join(BASE, 'calls.' + cmd), 'utf8').length / 2 <= Number(process.env['FLAKY_' + cmd.toUpperCase()] || 0)) { console.error('stub: ' + cmd + ' failed'); process.exit(1); }
if (cmd === 'cfg') { fs.writeFileSync(path.join(a, 'uri'), 'mongodb+srv://stub', { mode: 0o600 }); fs.writeFileSync(path.join(a, 'dump.yaml'), 'uri: "mongodb+srv://stub"\n', { mode: 0o600 }); fs.writeFileSync(path.join(a, 'pg_service.conf'), '[backup]\npassword=pgpass\n', { mode: 0o600 }); }
else if (cmd === 'live') fs.writeFileSync(path.join(a, 'live.json'), process.env.FAKE_LIVE || '{"users":1000,"userData":505,"bots":3}');
else if (cmd === 'alert') fs.appendFileSync(path.join(BASE, 'alerts.log'), a + '\n');
else { try { process.stdout.write(execFileSync('node', [path.join(BASE, 'bk-real.cjs'), ...process.argv.slice(2)])); } catch (e) { process.stdout.write(String(e.stdout)); process.exit(1); } }
EOF
cat > "$T/stub/gzip" << 'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = -t ] && [ "${FAKE_GZT:-ok}" = bad ]; then cat > /dev/null; exit 1; fi
exec /usr/bin/gzip "$@"
EOF
printf '%s\n' "process.exit(Number(process.env.FAKE_TG || 3))" > "$T/stub-tg.cjs"
chmod 700 "$T/tools/"* "$T/stub/gpg" "$T/stub/ssh" "$T/stub/gzip"
# a second, unrelated public key: the backup must refuse to encrypt to it
mkdir -m 700 "$T/otherkey"
gpg --batch --homedir "$T/otherkey" --passphrase '' --quick-gen-key "not-the-backup-key" ed25519 cert,sign never 2> /dev/null
gpg --batch --homedir "$T/otherkey" --armor --export > "$T/other-public.asc"
gpgconf --homedir "$T/otherkey" --kill all 2> /dev/null || true

new_env() { # fresh VM1 base + VM3 folder, seeded with 10 old good sets each (VM3: $1 sets, default 10)
  rm -rf "$T/base" "$T/vm3"
  mkdir -p "$T/base/archives" "$T/vm3/archives"
  cp "$SRC/backup.sh" "$SRC/prune.py" "$T/base/"
  cp "$SRC/bk.cjs" "$T/base/bk-real.cjs"
  cp "$T/stub-bk.cjs" "$T/base/bk.cjs"
  cp "$T/stub-tg.cjs" "$T/base/tg-upload.cjs"
  cp /root/tg-archives/mongo-full/backup-public.asc "$T/base/"
  cp "$SRC/prune.py" "$T/vm3/"
  sed "s#^BASE=/root/tg-archives/mongo-full#BASE=$T/vm3#" "$SRC/vm3-recv.sh" > "$T/vm3/vm3-recv.sh"
  for d in $(seq 1 "${1:-10}"); do
    s=$(date -u -d "-$d day" +%Y%m%dT224000Z); m="$(date -u -d "-$d day" +%F) 22:40:00 UTC"
    for side in base vm3; do
      [ "$side" = base ] && [ "$d" -gt 10 ] && continue
      for k in archive.gz.gpg sha256 manifest.json; do echo old > "$T/$side/archives/tgclients-$s.$k"; touch -d "$m" "$T/$side/archives/tgclients-$s.$k"; done
    done
  done
}
snap() { (cd "$T/$1/archives" && ls -1 | grep -v '^\.' | xargs -r sha256sum | sort) ; }
run() { # run <env assignments...>; sets RC and OUT
  RC=0
  env BACKOFF=0 BASE="$T/base" TOOLS="$T/tools" PGTOOLS="$T/tools" TESTROOT="$T" PATH="$T/stub:$PATH" NODE_PATH=/root/clients/node_modules "$@" \
    bash "$T/base/backup.sh" > "$T/out" 2>&1 || RC=$?
}
new_files() { comm -13 <(echo "$1") <(snap base) | awk '{print $2}' | grep -c . || true; }

failcase() { # failcase <name> <expected alert text> <env...>
  local name=$1 want=$2; shift 2
  want "$name" || return 0
  new_env; ${PRE:-:}; local b1 b3; b1=$(snap base); b3=$(snap vm3)
  run "$@"
  local a; a=$(cat "$T/base/alerts.log" 2> /dev/null)
  local parts; parts=$(ls -a "$T/base/archives" | grep -c '\.part$' || true)
  # old sets on both sides unchanged, no partial file, exit non-zero, exactly one alert with the reason
  if [ "$RC" -ne 0 ] && [ "$(grep -cE '^(❌|⚠)' <<< "$a")" = 1 ] && grep -q -- "$want" <<< "$a" \
     && [ -z "$(comm -23 <(echo "$b1") <(snap base))" ] && [ "$b3" = "$(snap vm3)" ] && [ "$parts" = 0 ]; then
    ok "$name (exit $RC, alert: ${a:0:110})"
  else
    bad "$name (exit $RC, alert: ${a:0:160}, parts $parts)"; sed -n '1,20p' "$T/base/logs/backup.log"
  fi
  ls /dev/shm | grep -q '^tgbk\.' && bad "$name left a tmpfs run dir" || true
}

# --- 1. success ------------------------------------------------------------
if want success; then
new_env; mkdir -p "$T/base/state"; echo $(( $(date +%s) - 30 * 3600 )) > "$T/base/state/last_ok"
run
n=$(ls "$T/base/archives" | grep -E '^tgclients-[0-9]{8}T[0-9]{6}Z\.archive\.gz\.gpg$' | sort | tail -n1)
base=${n%.archive.gz.gpg}
if [ "$RC" = 0 ] && [ -s "$T/vm3/archives/$n" ] && cmp -s "$T/base/archives/$base.postgres.sql.gz.gpg" "$T/vm3/archives/$base.postgres.sql.gz.gpg" \
   && [ "$(wc -l < "$T/base/archives/$base.sha256")" = 2 ] && grep -q '"public.payment_event": 100' "$T/base/archives/$base.manifest.json" \
   && [ "$(gpg --list-packets --homedir "$T" < "$T/base/archives/$base.postgres.sql.gz.gpg" 2>&1 | grep -c 'pubkey enc packet')" -ge 1 ] \
   && cmp -s "$T/base/archives/$n" "$T/vm3/archives/$n" \
   && (cd "$T/base/archives" && sha256sum -c --quiet "$base.sha256") && [ -s "$T/vm3/archives/$base.manifest.json" ] \
   && ! gzip -t < "$T/base/archives/$n" 2> /dev/null && [ "$(gpg --list-packets --homedir "$T" < "$T/base/archives/$n" 2>&1 | grep -c 'pubkey enc packet')" -ge 1 ] \
   && grep -q 'Telegram copy missing' "$T/base/alerts.log" && grep -q 'previous good backup was 30h ago' "$T/base/alerts.log" \
   && [ "$(ls "$T/base/archives" | grep -c manifest)" -lt 11 ] && [ "$(ls "$T/vm3/archives" | grep -c manifest)" -lt 11 ]; then
  ok "success: encrypted (not gzip, gpg pubkey packet), sha ok, same bytes on VM3, pruned both sides to $(ls "$T/base/archives" | grep -c manifest)/$(ls "$T/vm3/archives" | grep -c manifest) sets, missed-run + Telegram notes alerted"
else
  bad "success (exit $RC)"; cat "$T/out"; tail -n 20 "$T/base/logs/backup.log"; cat "$T/base/alerts.log"
fi
grep -q 'mongodb+srv' "$T/base/logs/"* && bad "URI found in logs" || ok "no URI in logs"
fi

# --- 2. failure paths --------------------------------------------------------
failcase "dump fails mid-way" "pipe failed" FAKE_DUMP=failmid
failcase "encryption fails" "pipe failed" FAKE_GPG=fail
failcase "VM3 unreachable" "copy to VM3 failed" FAKE_SSH=down
failcase "disk low" "disk low" MIN_FREE_MB=999999999
# --- 2b. a finished dump is kept, whatever fails after it ---------------------
calls() { wc -l < "$T/base/calls.$1" 2> /dev/null || echo 0; }
keptcase() { # keptcase <name> <alert text> <on VM3: 1|0> <env...>: exit non-zero, one alert, new file kept, nothing old deleted
  local name=$1 want=$2 on3=$3; shift 3
  want "$name" || return 0
  new_env; local b1 b3 a n; b1=$(snap base); b3=$(snap vm3)
  run "$@"; a=$(cat "$T/base/alerts.log" 2> /dev/null)
  n=$(comm -13 <(echo "$b1") <(snap base) | awk '{print $2}' | grep 'archive.gz.gpg$')
  if [ "$RC" -ne 0 ] && [ "$(grep -cE '^(❌|⚠)' <<< "$a")" = 1 ] && grep -q -- "$want" <<< "$a" && grep -q 'is saved on VM1' <<< "$a" \
     && [ -n "$n" ] && [ -s "$T/base/archives/${n%.archive.gz.gpg}.manifest.json" ] && [ "$([ -s "$T/vm3/archives/$n" ] && echo 1 || echo 0)" = "$on3" ] \
     && [ -z "$(comm -23 <(echo "$b1") <(snap base))" ] && [ -z "$(comm -23 <(echo "$b3") <(snap vm3))" ] \
     && [ "$(calls dump)" = 1 ] && grep -q "Telegram copy missing" <<< "$a" && [ ! -e "$T/base/state/last_ok" ]; then
    ok "$name: kept, 1 dump, Telegram still tried (exit $RC)"
  else bad "$name (exit $RC, new ${n:-none}, dumps $(calls dump), alert ${a:0:200})"; fi
}
keptcase "count mismatch" "count check: userData dumped 500 live 900" 1 'FAKE_LIVE={"users":1000,"userData":900,"bots":3}'
keptcase "collection missing from dump" "newColl missing from dump" 1 'FAKE_LIVE={"users":1000,"userData":500,"bots":3,"newColl":7}'
keptcase "live counts never readable" "no live counts" 1 FLAKY_LIVE=99
keptcase "Postgres dump always fails" "Postgres (payments and history) is not in this backup: pipe failed" 1 FAKE_PG=fail
keptcase "Postgres dump cut short" "the dump is cut short" 1 FAKE_PG=short
keptcase "Postgres payments missing" "payments dumped 20 live 100" 1 FAKE_PGROWS=20
keptcase "VM3 down all night" "copy to VM3 failed" 0 FAKE_SSH=down
# --- 2c. a passing fault is retried and the run ends good ----------------------
flaky() { # flaky <name> <stub counted> <want calls> <env...>
  local name=$1 what=$2 n=$3; shift 3
  want "$name" || return 0
  new_env; run "$@"
  if [ "$RC" = 0 ] && [ "$(calls "$what")" = "$n" ] && [ -s "$T/base/state/last_ok" ] && ! grep -q '^❌' "$T/base/alerts.log"; then ok "$name: recovered (exit 0)"
  else bad "$name (exit $RC, $what calls $(calls "$what"))"; tail -n 5 "$T/base/logs/backup.log"; fi
}
flaky "dump fails twice, then works" dump 3 FLAKY_DUMP=2
flaky "config fails twice, then works" cfg 3 FLAKY_CFG=2
flaky "Postgres fails twice, then works" pg 3 FLAKY_PG=2
flaky "live counts fail once, then work" live 2 FLAKY_LIVE=1
flaky "VM3 copy fails twice, then works" ssh 7 FLAKY_SSH=2
flaky "VM3 saved the file but its answer was lost" ssh 6 FAKE_SSH=lostreply
if want "three tries"; then new_env; run FAKE_DUMP=failmid
if [ "$RC" -ne 0 ] && [ "$(calls dump)" = 3 ]; then ok "three tries: a dump that always fails stops after 3"; else bad "three tries (exit $RC, dumps $(calls dump))"; fi; fi
failcase "gzip integrity check fails" "gzip integrity check failed" FAKE_GZT=bad
failcase "encrypted file empty" "encrypted file is empty" FAKE_GPG=empty
failcase "VM3 answers a wrong sha" "VM3 answered: ok 0000" FAKE_SSH=badok
swapkey() { cp "$T/other-public.asc" "$T/base/backup-public.asc"; }
PRE=swapkey failcase "public key file is not the pinned key" "not the pinned backup key"
# VM3 holds many old sets: deleting them all in one run is refused, nothing on VM3 deleted, alert sent
if want "mass prune"; then new_env 30; b3=$(snap vm3); run
if [ "$RC" -ne 0 ] && grep -q "VM3 clean-up refused" "$T/base/alerts.log" && [ -z "$(comm -23 <(echo "$b3") <(snap vm3))" ]; then
  ok "VM3 prune of 30 old sets refused (exit $RC, nothing deleted, alert)"; else bad "mass prune on VM3 (exit $RC)"; cat "$T/base/alerts.log"; fi
fi
# lock held by another run
if want overlap; then new_env; (flock 9; sleep 8) 9> "$T/base/.lock" & sleep 1
b1=$(snap base); run; wait
if [ "$RC" -ne 0 ] && grep -q "holds the lock" "$T/base/alerts.log" && [ "$b1" = "$(snap base)" ]; then ok "overlap: lock held -> exit $RC, alert, nothing changed"; else bad "overlap (exit $RC)"; fi; fi
# Telegram upload failure does not fail the backup but alerts
if want telegram; then new_env; run FAKE_TG=1
if [ "$RC" = 0 ] && grep -q "upload failed (exit 1)" "$T/base/alerts.log"; then ok "Telegram upload error: backup kept, exit 0, alert sent"; else bad "telegram error case (exit $RC)"; fi; fi

# --- 3. cut off mid-run ------------------------------------------------------
bg() { # start backup.sh in its own process group with a slow dump; echo its pgid
  env BASE="$T/base" TOOLS="$T/tools" PGTOOLS="$T/tools" TESTROOT="$T" PATH="$T/stub:$PATH" NODE_PATH=/root/clients/node_modules FAKE_DUMP=slow \
    setsid bash "$T/base/backup.sh" > "$T/out" 2>&1 &
  BGPID=$!
}
if want cutoff; then
new_env; b1=$(snap base); bg; sleep 4
parts_mid=$(ls -a "$T/base/archives" | grep -c '\.part$' || true); rd=$(cat "$T/base/state/run_dir" 2> /dev/null)
kill -TERM -- -"$BGPID"; RC=0; wait "$BGPID" || RC=$?; sleep 1
left=$(pgrep -f "$T/tools/mongodump" | wc -l)
if [ "$parts_mid" = 1 ] && [ "$RC" -ne 0 ] && [ "$(grep -cE '^(❌|⚠)' "$T/base/alerts.log")" = 1 ] && grep -q "step dump" "$T/base/alerts.log" \
   && [ "$(ls -a "$T/base/archives" | grep -c '\.part$')" = 0 ] && [ -n "$rd" ] && [ ! -e "$rd" ] && [ "$left" = 0 ] \
   && [ -z "$(comm -23 <(echo "$b1") <(snap base))" ]; then
  ok "cut off by SIGTERM mid-dump: exit $RC, one alert ($(cut -c1-90 "$T/base/alerts.log")), .part and tmpfs URI folder removed, no child left"
else bad "SIGTERM cut-off (exit $RC parts_mid $parts_mid left $left rd ${rd:+set})"; cat "$T/base/alerts.log"; fi
new_env; bg; sleep 4; rd=$(cat "$T/base/state/run_dir" 2> /dev/null)
kill -KILL -- -"$BGPID"; wait "$BGPID" 2> /dev/null; sleep 1
k_parts=$(ls -a "$T/base/archives" | grep -c '\.part$' || true); k_uri=$([ -f "$rd/uri" ] && echo 1 || echo 0)
# timeout(1) puts mongodump in its own process group, so it outlives the SIGKILL and keeps fd 9:
# the lock stays held until it ends. That is wanted (no overlap). Show it, then wait it out.
run; lock_rc=$RC
for _ in $(seq 45); do pgrep -f "$T/tools/mongodump" > /dev/null || break; sleep 1; done
: > "$T/base/alerts.log"
run
if [ "$k_parts" = 1 ] && [ "$k_uri" = 1 ] && [ "$RC" = 0 ] && [ ! -e "$rd" ] && [ "$(ls -a "$T/base/archives" | grep -c '\.part$')" = 0 ] \
   && [ "$lock_rc" -ne 0 ] && grep -q "cleaned 2 leftover" "$T/base/alerts.log"; then
  ok "SIGKILL mid-dump leaves .part + tmpfs URI file (no trap can run) and the orphan dump keeps the lock (a run meanwhile exits $lock_rc); next run removes both leftovers, alerts 'cleaned 2 leftover(s)', exit 0"
else bad "SIGKILL leftovers (parts $k_parts uri $k_uri lock_rc $lock_rc next exit $RC)"; cat "$T/base/alerts.log"; [ -n "$rd" ] && rm -rf "$rd"; fi
fi

# --- 4. VM3 receive guard (vm3-recv.sh called directly) -------------------------
new_env
recv() { RC=0; OUT=$(printf '%s' "$3" | SSH_ORIGINAL_COMMAND="$1 $2" bash "$T/vm3/vm3-recv.sh" 2>&1) || RC=$?; }
good=$(printf data | sha256sum | cut -d' ' -f1); now=$(date -u +%Y%m%dT%H%M%SZ)
chk() { [ "$RC" = "$2" ] && grep -q -- "$3" <<< "$OUT" && ok "vm3-recv: $1 -> exit $RC ($OUT)" || bad "vm3-recv: $1 (exit $RC: $OUT)"; }
recv put "tgclients-$now.sha256 $good" data; chk "good put" 0 "ok $good"
recv put "tgclients-$now.sha256 $good" data; chk "same file sent again" 0 "ok $good"
recv put "tgclients-$now.sha256 $(printf other | sha256sum | cut -d' ' -f1)" other; chk "file already exists with other bytes" 5 "already exists"
recv put "tgclients-$now.manifest.json $(printf other | sha256sum | cut -d' ' -f1)" data; chk "sha mismatch" 4 "sha256 mismatch"
[ ! -e "$T/vm3/archives/tgclients-$now.manifest.json" ] && [ "$(ls -a "$T/vm3/archives" | grep -c '\.part$')" = 0 ] && ok "vm3-recv: mismatch left no file" || bad "vm3-recv: mismatch left a file"
recv put "tgclients-$now.postgres.sql.gz.gpg $good" data; chk "good Postgres put" 0 "ok $good"
recv put "../tgclients-$now.sha256 $good" data; chk "path escape" 2 "bad arguments"
recv put "tgclients-$now.sh $good" data; chk "name outside the regex" 2 "bad arguments"
recv put "tgclients-$(date -u -d '+3 day' +%Y%m%dT%H%M%SZ).sha256 $good" data; chk "stamp 3 days ahead" 6 "out of range"
recv put "tgclients-20190101T000000Z.sha256 $good" data; chk "stamp before 2020" 6 "out of range"
recv put "tgclients-20261340T000000Z.sha256 $good" data; chk "impossible date" 6 "bad stamp"
recv prune "../x" ""; chk "prune with a bad stamp" 2 "bad arguments"

# --- 5. check-fresh.sh (VM3 missed-run check) -----------------------------------
cf() { # cf <name> <want rc> <want alert or -> <archive stamp or -> [FAKE_ALERT]
  rm -rf "$T/cf"; mkdir -p "$T/cf/archives"; cp "$SRC/check-fresh.sh" "$T/cf/"
  cat > "$T/cf/bk.cjs" << 'EOF'
if (process.env.FAKE_ALERT === 'fail') { console.error('alert not delivered'); process.exit(1); }
require('fs').appendFileSync(process.env.BASE + '/alerts.log', process.argv[3] + '\n');
EOF
  [ "$4" != - ] && echo '{}' > "$T/cf/archives/tgclients-$4.manifest.json"
  RC=0; OUT=$(env BASE="$T/cf" FAKE_ALERT="${5:-}" bash "$T/cf/check-fresh.sh" 2>&1) || RC=$?
  local a; a=$(cat "$T/cf/alerts.log" 2> /dev/null)
  local want_ok=0
  if [ "$3" = - ]; then [ -z "$a" ] && want_ok=1; else grep -q -- "$3" <<< "$a" && want_ok=1; fi
  if [ "$RC" = "$2" ] && [ "$want_ok" = 1 ]; then ok "check-fresh: $1 -> exit $RC ${a:0:90}"
  else bad "check-fresh: $1 (exit $RC, alert ${a:0:120}, out ${OUT:0:120})"; fi
}
cf "fresh copy" 0 - "$(date -u -d '-2 hour' +%Y%m%dT%H%M%SZ)"
cf "30 h old" 1 "is missing" "$(date -u -d '-30 hour' +%Y%m%dT%H%M%SZ)"
cf "dated 2 days in the future" 1 "dated in the future" "$(date -u -d '+2 day' +%Y%m%dT%H%M%SZ)"
cf "no copy at all" 1 "No database backup found" -
cf "alert cannot be delivered" 2 - "$(date -u -d '-30 hour' +%Y%m%dT%H%M%SZ)" fail

echo "$PASS passed, $FAILN failed"
[ "$FAILN" = 0 ]
