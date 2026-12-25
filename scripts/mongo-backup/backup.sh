#!/usr/bin/env bash
# Nightly encrypted full backup of Mongo tgclients. Runs from cron on VM1.
# Plan and runbook: local/docs/2026-12-25-mongo-daily-backup-plan.md
#
# Plaintext exists only inside the pipe: mongodump | gzip | tee(gzip -t) | gpg > file.
# The VM holds only the public key. The Mongo URI lives only in a 0600 file on tmpfs.
# Exit 0 = good backup on VM1 and VM3. Any other exit alerts once and deletes nothing.
set -euo pipefail
umask 077

BASE=${BASE:-/root/tg-archives/mongo-full}
TOOLS=${TOOLS:-/opt/mongodb-tools/tools/bin}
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
RUN="" STEP=start ALERTED=0 NOTE="" START=$(date +%s)

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >> "$BASE/logs/backup.log"; }
alert() { node "$BASE/bk.cjs" alert "$1" >> "$BASE/logs/backup.log" 2>&1 || log "alert send failed"; }
failtext() { printf '❌ Database backup FAILED tonight. Older backups are safe.\nReason: %s\nWhere: VM1, step %s (%s)%s' "$1" "$STEP" "$NAME" "${NOTE:+
Also: $NOTE}"; }
fail() { log "FAIL $NAME step=$STEP: $1"; alert "$(failtext "$1")"; ALERTED=1; exit 1; }
on_exit() {
  local rc=$?
  [ "$rc" -eq 0 ] || pkill -TERM -P $$ 2> /dev/null || true
  rm -f "$GPGF.part"
  if [ -n "$RUN" ]; then gpgconf --homedir "$RUN/gnupg" --kill all >/dev/null 2>&1 || true; rm -rf "$RUN" "$BASE/state/run_dir"; fi
  if [ "$rc" -ne 0 ] && [ "$ALERTED" = 0 ]; then
    log "FAIL $NAME step=$STEP exit $rc"
    alert "$(failtext "it was cut off (exit $rc)")"
  fi
  exit "$rc"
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

STEP=lock
exec 9> "$BASE/.lock"
flock -n 9 || fail "previous run still holds the lock"
# A run killed with SIGKILL (or a reboot) cannot clean up. We hold the lock, so its leftovers are safe to remove:
# the partial archive and its tmpfs folder (which holds the URI file).
leftover=$(ls -1 "$ARC" | grep -cE '^tgclients-[0-9]{8}T[0-9]{6}Z\.archive\.gz\.gpg\.part$' || true)
rm -f "$ARC"/tgclients-*.archive.gz.gpg.part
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
node "$BASE/bk.cjs" cfg "$RUN" >> "$BASE/logs/backup.log" 2>&1 || fail "could not fetch the Mongo config"
"$TOOLS/mongodump" --version 2> /dev/null | awk 'NR==1' > "$RUN/tools.txt" || true

STEP=dump
set +e
# Read preference secondaryPreferred is set inside the dump URI (bk.cjs dumpUri): the URI wins over a flag.
timeout 1800 "$TOOLS/mongodump" --config="$RUN/dump.yaml" --db=tgclients \
    --numParallelCollections=1 --archive 2> "$RUN/dump.log" \
  | gzip -6 \
  | tee >(gzip -t 2> /dev/null; echo $? > "$RUN/gz.rc") \
  | gpg --batch --no-tty --homedir "$RUN/gnupg" --trust-model always \
        --recipient-file "$BASE/backup-public.asc" --compress-algo none --encrypt > "$GPGF.part"
ps=("${PIPESTATUS[@]}")
set -e
for _ in $(seq 60); do [ -s "$RUN/gz.rc" ] && break; sleep 1; done
sed -E 's#mongodb(\+srv)?://[^[:space:]]*#<uri>#g' "$RUN/dump.log" > "$BASE/logs/mongodump-last.log"
[ "${ps[*]}" = "0 0 0 0" ] || fail "pipe failed (mongodump gzip tee gpg = ${ps[*]})"
[ "$(cat "$RUN/gz.rc" 2> /dev/null)" = 0 ] || fail "gzip integrity check failed"
[ -s "$GPGF.part" ] || fail "encrypted file is empty"

STEP=verify
node "$BASE/bk.cjs" live "$RUN" >> "$BASE/logs/backup.log" 2>&1 || fail "could not read live counts"
if ! out=$(node "$BASE/bk.cjs" compare "$RUN" 2>&1); then fail "count check: ${out:0:300}"; fi
log "$out"

STEP=seal
SHA=$(sha256sum "$GPGF.part" | cut -d' ' -f1)
BYTES=$(stat -c %s "$GPGF.part")
mv "$GPGF.part" "$GPGF"
printf '%s  %s\n' "$SHA" "$NAME.archive.gz.gpg" > "$ARC/$NAME.sha256"
node "$BASE/bk.cjs" manifest "$RUN" "$NAME" "$BYTES" "$SHA" "$(( $(date +%s) - START ))" >> "$BASE/logs/backup.log" 2>&1 \
  || fail "could not write the manifest"

STEP=vm3
for f in "$NAME.archive.gz.gpg" "$NAME.sha256" "$NAME.manifest.json"; do
  if ! out=$(put3 "$f"); then fail "copy to VM3 failed for $f: $out"; fi
done

STEP=telegram
set +e
timeout -k 30 1200 node "$BASE/tg-upload.cjs" upload "$GPGF" "$RUN/uri" >> "$BASE/logs/backup.log" 2>&1
tg=$?
set -e
if [ "$tg" -eq 0 ]; then
  if ! out=$(put3 "$NAME.telegram.json"); then NOTE="${NOTE:+$NOTE; }telegram.json not on VM3: $out"; fi
elif [ "$tg" -eq 3 ]; then
  NOTE="${NOTE:+$NOTE; }Telegram copy missing: no usable DB_BACKUPS bot"
else
  NOTE="${NOTE:+$NOTE; }Telegram copy missing: upload failed (exit $tg)"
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
