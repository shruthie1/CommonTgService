#!/usr/bin/env bash
# Nightly encrypted full backup of Mongo tgclients, plus the Postgres payment ledger and history. Runs from cron on VM1.
# Plan and runbook: local/docs/2026-12-25-mongo-daily-backup-plan.md
#
# Plaintext exists only inside the pipe: mongodump | gzip | tee(gzip -t) | gpg > file.
# The VM holds only the public key. The Mongo URI lives only in a 0600 file on tmpfs.
# Exit 0 = good backup on VM1 and VM3. Any other exit alerts once and deletes no older backup.
# Config, dump, count check, Postgres and VM3 copy each get 3 tries. A finished dump is never thrown away:
# if only the count check, Postgres or the VM3 copy fails, the file is kept and the alert says what is wrong.
set -euo pipefail
umask 077

BASE=${BASE:-/root/tg-archives/mongo-full}
TOOLS=${TOOLS:-/opt/mongodb-tools/tools/bin}
PGTOOLS=${PGTOOLS:-/opt/pg-tools/usr/lib/postgresql/17/bin}   # must be at least the server's major version
PGLIBS=/opt/pg-tools/usr/lib/x86_64-linux-gnu
MIN_FREE_MB=${MIN_FREE_MB:-2048}
VM3=root@187.127.137.85
PIN_FPR=D6AB8C96400A8C1D1879311CA3C21FFE37A56791   # the only key backups may be encrypted to
ARC=$BASE/archives
export BASE NODE_PATH=${NODE_PATH:-/root/clients/node_modules}
mkdir -p "$ARC" "$BASE/logs" "$BASE/state"
renice -n 10 -p $$ > /dev/null 2>&1 || true      # children inherit: stay out of the way of live work
ionice -c 2 -n 7 -p $$ > /dev/null 2>&1 || true

TS=$(date -u +%Y%m%dT%H%M%SZ)
NAME=tgclients-$TS
GPGF=$ARC/$NAME.archive.gz.gpg
PGF=$ARC/$NAME.postgres.sql.gz.gpg
BACKOFF=${BACKOFF:-60}      # seconds before try 2; try 3 waits 5 times longer
RUN="" STEP=start ALERTED=0 NOTE="" WHY="" SUSPECT="" PGERR="" VM3ERR="" START=$(date +%s)

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >> "$BASE/logs/backup.log"; }
alert() { node "$BASE/bk.cjs" alert "$1" >> "$BASE/logs/backup.log" 2>&1 || log "alert send failed"; }
failtext() { printf '❌ Database backup FAILED tonight. Older backups are safe.\nReason: %s\nWhere: VM1, step %s (%s)%s' "$1" "$STEP" "$NAME" "${NOTE:+
Also: $NOTE}"; }
fail() { log "FAIL $NAME step=$STEP: $1"; alert "$(failtext "$1")"; ALERTED=1; exit 1; }
on_exit() {
  local rc=$?
  [ "$rc" -eq 0 ] || pkill -TERM -P $$ 2> /dev/null || true
  rm -f "$GPGF.part" "$PGF.part"
  if [ -n "$RUN" ]; then gpgconf --homedir "$RUN/gnupg" --kill all >/dev/null 2>&1 || true; rm -rf "$RUN" "$BASE/state/run_dir"; fi
  if [ "$rc" -ne 0 ] && [ "$ALERTED" = 0 ]; then
    log "FAIL $NAME step=$STEP exit $rc"
    alert "$(failtext "it was cut off (exit $rc)")"
  fi
  exit "$rc"
}
retry() { # retry <what> <command...>: 3 tries. The command sets WHY when it fails.
  local what=$1 i wait=$BACKOFF; shift
  for i in 1 2 3; do
    "$@" && return 0
    log "$what: try $i of 3 failed: $WHY"
    [ "$i" -lt 3 ] || return 1
    sleep "$wait" 9>&- & wait $!      # in the background, so a stop signal is handled at once
    wait=$((wait * 5))
  done
}
trap on_exit EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
v3() { # v3 <timeout s> <command...>
  local t=$1; shift
  timeout "$t" ssh -i "$BASE/id_vm3" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes \
    -o UserKnownHostsFile="$BASE/known_hosts_vm3" -o ConnectTimeout=20 -o ServerAliveInterval=15 "$VM3" "$@"
}
put3() { # put3 <file name in ARC>: copy to VM3; VM3 keeps it only if its sha256 matches ours
  local f=$1 sha out
  sha=$(sha256sum "$ARC/$f" | cut -d' ' -f1)
  out=$(v3 900 put "$f" "$sha" < "$ARC/$f" 2>&1) || { echo "${out:0:200}"; return 1; }
  [ "$out" = "ok $sha" ] || { echo "VM3 answered: ${out:0:200}"; return 1; }
}
copy3() { WHY=$(put3 "$1"); }
get_config() {
  node "$BASE/bk.cjs" cfg "$RUN" >> "$BASE/logs/backup.log" 2>&1 || { WHY="could not fetch the Mongo config"; return 1; }
}
dump_once() {
  local ps
  rm -f "$GPGF.part" "$RUN/gz.rc"
  # Read preference secondaryPreferred is set inside the dump URI (bk.cjs dumpUri): the URI wins over a flag.
  timeout 1800 "$TOOLS/mongodump" --config="$RUN/dump.yaml" --db=tgclients \
      --numParallelCollections=1 --archive 2> "$RUN/dump.log" \
    | gzip -6 \
    | tee >(gzip -t 2> /dev/null; echo $? > "$RUN/gz.rc") \
    | gpg --batch --no-tty --homedir "$RUN/gnupg" --trust-model always \
          --recipient-file "$BASE/backup-public.asc" --compress-algo none --encrypt > "$GPGF.part"
  ps=("${PIPESTATUS[@]}")
  for _ in $(seq 60); do [ -s "$RUN/gz.rc" ] && break; sleep 1; done
  sed -E 's#mongodb(\+srv)?://[^[:space:]]*#<uri>#g' "$RUN/dump.log" > "$BASE/logs/mongodump-last.log"
  [ "${ps[*]}" = "0 0 0 0" ] || { WHY="pipe failed (mongodump gzip tee gpg = ${ps[*]})"; return 1; }
  [ "$(cat "$RUN/gz.rc" 2> /dev/null)" = 0 ] || { WHY="gzip integrity check failed"; return 1; }
  [ -s "$GPGF.part" ] || { WHY="encrypted file is empty"; return 1; }
}
count_once() { # compares the finished dump with fresh live counts; never repeats the dump (Atlas Free read limit)
  local out
  rm -f "$RUN/live.json"
  node "$BASE/bk.cjs" live "$RUN" >> "$BASE/logs/backup.log" 2>&1 || true
  out=$(node "$BASE/bk.cjs" compare "$RUN" 2>&1) || { WHY=${out:0:300}; return 1; }
  log "$out"
}
pg() { # pg <tool> <args...>: the login is only in a 0600 file on tmpfs, never on argv
  LD_LIBRARY_PATH=$PGLIBS PGSERVICEFILE="$RUN/pg_service.conf" PGCONNECT_TIMEOUT=20 timeout 900 "$PGTOOLS/$1" --dbname=service=backup "${@:2}"
}
pg_once() {
  # Schema public, without the rows of 3 raw log tables that are deleted after 7 to 90 days anyway.
  # With them a dump is about 150 MB a night, close to the 5 GB a month that Supabase Free allows.
  local ps before rows
  rm -f "$PGF.part" "$RUN/pg.rows"
  before=$(pg psql -XAtc 'select count(*) from public.payment_event' 2> "$RUN/pg.log") || { WHY="could not count the payments"; log "psql: $(tail -n 1 "$RUN/pg.log")"; return 1; }
  pg pg_dump --schema=public --no-owner --no-privileges --lock-wait-timeout=60s \
      --exclude-table-data='public.promotion_send*' --exclude-table-data=public.conversion_event \
      --exclude-table-data=public.analytics_batch 2> "$RUN/pg.log" \
    | tee >(LC_ALL=C awk '/^COPY public\./ {t = $2; n = 0; c = 1; next}
                 c && /^\\\.$/ {print t, n; c = 0; next}
                 c {n++; next}
                 /^-- PostgreSQL database dump complete/ {print "complete"}
                 END {print "end"}' > "$RUN/pg.rows") \
    | gzip -6 \
    | gpg --batch --no-tty --homedir "$RUN/gnupg" --trust-model always \
          --recipient-file "$BASE/backup-public.asc" --compress-algo none --encrypt > "$PGF.part"
  ps=("${PIPESTATUS[@]}")
  for _ in $(seq 60); do grep -qx end "$RUN/pg.rows" 2> /dev/null && break; sleep 1; done
  [ "${ps[*]}" = "0 0 0 0" ] || { WHY="pipe failed (pg_dump tee gzip gpg = ${ps[*]})"; log "pg_dump: $(tail -n 1 "$RUN/pg.log")"; return 1; }
  grep -qx complete "$RUN/pg.rows" || { WHY="the dump is cut short"; return 1; }
  rows=$(awk '$1 == "public.payment_event" {print $2}' "$RUN/pg.rows")
  [ "${rows:-0}" -gt 0 ] && [ "$rows" -ge $((before - 50)) ] || { WHY="payments dumped ${rows:-0} live $before"; return 1; }
  [ -s "$PGF.part" ] || { WHY="encrypted file is empty"; return 1; }
  log "postgres ok: $rows payments, $(grep -c '^public\.' "$RUN/pg.rows") tables"
}
tg_copy() { # tg_copy <file> <what> <record file>: a failed Telegram copy is a note, not a failed backup
  local rc=0
  timeout -k 30 1200 node "$BASE/tg-upload.cjs" upload "$1" "$RUN/uri" >> "$BASE/logs/backup.log" 2>&1 || rc=$?
  case $rc in
    0) local out; [ -n "$VM3ERR" ] || out=$(put3 "$3") || NOTE="${NOTE:+$NOTE; }$3 not on VM3: $out" ;;
    3) NOTE="${NOTE:+$NOTE; }Telegram copy missing ($2): no usable DB_BACKUPS bot" ;;
    *) NOTE="${NOTE:+$NOTE; }Telegram copy missing ($2): upload failed (exit $rc)" ;;
  esac
}

STEP=lock
exec 9> "$BASE/.lock"
flock -n 9 || fail "previous run still holds the lock"
# A run killed with SIGKILL (or a reboot) cannot clean up. We hold the lock, so its leftovers are safe to remove:
# the partial archive and its tmpfs folder (which holds the URI file).
leftover=$(ls -1 "$ARC" | grep -cE '^tgclients-[0-9]{8}T[0-9]{6}Z\.(archive|postgres\.sql)\.gz\.gpg\.part$' || true)
rm -f "$ARC"/tgclients-*.archive.gz.gpg.part "$ARC"/tgclients-*.postgres.sql.gz.gpg.part
if [ -s "$BASE/state/run_dir" ]; then
  old=$(cat "$BASE/state/run_dir")
  case "$old" in /dev/shm/tgbk.??????) [ -d "$old" ] && { rm -rf "$old"; leftover=$((leftover + 1)); } ;; esac
  rm -f "$BASE/state/run_dir"
fi
[ "$leftover" -eq 0 ] || NOTE="cleaned $leftover leftover(s) of a killed run"

# Missed-run notice: say so when the last good run is older than 26 h.
if [ -s "$BASE/state/last_ok" ]; then
  age_h=$(( ($(date +%s) - $(cat "$BASE/state/last_ok")) / 3600 ))
  [ "$age_h" -ge 26 ] && NOTE="${NOTE:+$NOTE; }previous good backup was ${age_h}h ago"
fi
log "start $NAME"

STEP=disk
free_mb=$(df -Pm "$ARC" | awk 'NR==2{print $4}')
last=$(ls -1 "$ARC" | grep -E '^tgclients-[0-9]{8}T[0-9]{6}Z\.archive\.gz\.gpg$' | sort | tail -n 1 || true)
need=$MIN_FREE_MB
if [ -n "$last" ]; then
  three=$(( $(stat -c %s "$ARC/$last") * 3 / 1048576 ))
  [ "$three" -gt "$need" ] && need=$three
fi
[ "$free_mb" -ge "$need" ] || fail "disk low: ${free_mb} MB free, need ${need} MB"

STEP=config
RUN=$(mktemp -d /dev/shm/tgbk.XXXXXX)
echo "$RUN" > "$BASE/state/run_dir"
mkdir -m 700 "$RUN/gnupg"
keys=$(gpg --batch --homedir "$RUN/gnupg" --with-colons --show-keys "$BASE/backup-public.asc" 2> /dev/null || true)
[ "$(grep -c '^pub' <<< "$keys")" = 1 ] && [ "$(awk -F: '/^fpr/{print $10; exit}' <<< "$keys")" = "$PIN_FPR" ] \
  || fail "the public key file is not the pinned backup key"
retry "config" get_config || fail "$WHY"
"$TOOLS/mongodump" --version 2> /dev/null | awk 'NR==1' > "$RUN/tools.txt" || true

STEP=dump
retry "dump" dump_once || fail "$WHY"

STEP=verify
retry "count check" count_once || SUSPECT="count check: $WHY"

STEP=postgres
retry "postgres" pg_once || PGERR="Postgres (payments and history) is not in this backup: $WHY"

STEP=seal
SHA=$(sha256sum "$GPGF.part" | cut -d' ' -f1)
BYTES=$(stat -c %s "$GPGF.part")
mv "$GPGF.part" "$GPGF"
printf '%s  %s\n' "$SHA" "$NAME.archive.gz.gpg" > "$ARC/$NAME.sha256"
FILES=("$NAME.archive.gz.gpg")
if [ -z "$PGERR" ]; then
  mv "$PGF.part" "$PGF"
  (cd "$ARC" && sha256sum "$NAME.postgres.sql.gz.gpg") >> "$ARC/$NAME.sha256"
  FILES+=("$NAME.postgres.sql.gz.gpg")
fi
FILES+=("$NAME.sha256" "$NAME.manifest.json")
node "$BASE/bk.cjs" manifest "$RUN" "$NAME" "$BYTES" "$SHA" "$(( $(date +%s) - START ))" >> "$BASE/logs/backup.log" 2>&1 \
  || fail "could not write the manifest"

STEP=vm3
for f in "${FILES[@]}"; do
  retry "VM3 copy" copy3 "$f" || { VM3ERR="copy to VM3 failed for $f: $WHY"; break; }
done

STEP=telegram
tg_copy "$GPGF" Mongo "$NAME.telegram.json"
[ -n "$PGERR" ] || tg_copy "$PGF" Postgres "$NAME.postgres.telegram.json"

# The file is saved, but something is wrong: say so, and keep every older backup.
if [ -n "$SUSPECT$PGERR$VM3ERR" ]; then
  STEP=check
  why=$(printf '%s\n' "$SUSPECT" "$PGERR" "$VM3ERR" | grep . | paste -sd ';' -)
  why="${why//;/; }${NOTE:+
Also: $NOTE}"
  log "KEPT $NAME bytes=$BYTES sha256=$SHA: $why"
  alert "$(printf '⚠️ Tonight\047s database backup is saved on VM1, but needs a look.\nReason: %s\nNo older backup was deleted.\nFile: %s' "$why" "$NAME")"
  ALERTED=1
  exit 1
fi

STEP=prune
if ! out=$(python3 "$BASE/prune.py" "$ARC" --protect "$TS" 2>&1); then fail "VM1 clean-up refused: ${out:0:200}"; fi
log "$out"
if ! out=$(v3 120 prune "$TS" < /dev/null 2>&1); then fail "VM3 clean-up refused: ${out:0:200}"; fi
log "vm3 $out"

STEP=done
date +%s > "$BASE/state/last_ok"
log "OK $NAME bytes=$BYTES sha256=$SHA secs=$(( $(date +%s) - START ))${NOTE:+ note: $NOTE}"
[ -z "$NOTE" ] || alert "$(printf '⚠️ Database backup is saved, but needs a look.\n%s\nFile: %s' "$NOTE" "$NAME")"
