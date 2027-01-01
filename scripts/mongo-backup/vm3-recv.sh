#!/usr/bin/env bash
# VM3 forced command for the VM1 backup key (root/.ssh/authorized_keys2, restrict + from=VM1).
# Allowed: "put <name> <sha256>" (file on stdin, kept only if the sha256 matches) and "prune <stamp>".
# A name whose stamp is not a real date, before 2020, or more than 1 day ahead of now is refused,
# so a stolen VM1 key cannot plant names that push real sets out of retention.
set -euo pipefail
umask 077
BASE=/root/tg-archives/mongo-full
ARC=$BASE/archives
mkdir -p "$ARC"
read -r verb name sha extra <<< "${SSH_ORIGINAL_COMMAND:-}" || true
case "${verb:-}" in
  put)
    re='^tgclients-[0-9]{8}T[0-9]{6}Z\.(archive\.gz\.gpg|postgres\.sql\.gz\.gpg|sha256|manifest\.json|telegram\.json|postgres\.telegram\.json)$'
    [[ ${name:-} =~ $re && ${sha:-} =~ ^[0-9a-f]{64}$ && -z ${extra:-} ]] || { echo "bad arguments"; exit 2; }
    st=${name#tgclients-}; st=${st%%.*}
    t=$(date -u -d "${st:0:4}-${st:4:2}-${st:6:2} ${st:9:2}:${st:11:2}:${st:13:2}" +%s 2> /dev/null) || { echo "bad stamp"; exit 6; }
    [ "$(date -u -d "@$t" +%Y%m%dT%H%M%SZ)" = "$st" ] || { echo "bad stamp"; exit 6; }
    [ "$t" -ge 1577836800 ] && [ "$t" -le $(( $(date +%s) + 86400 )) ] || { echo "stamp out of range"; exit 6; }
    [ ! -e "$ARC/$name" ] || {
      # Same bytes already here: the earlier answer was lost and VM1 is trying again.
      [ "$(sha256sum "$ARC/$name" | cut -d' ' -f1)" = "$sha" ] && { cat > /dev/null; echo "ok $sha"; exit 0; }
      echo "already exists"; exit 5; }
    free=$(df -Pm "$ARC" | awk 'NR==2{print $4}')
    [ "$free" -ge 1024 ] || { echo "disk low: ${free} MB"; exit 3; }
    tmp=$ARC/.$name.part
    trap 'rm -f "$tmp"' EXIT
    head -c 4000000000 > "$tmp"
    got=$(sha256sum "$tmp" | cut -d' ' -f1)
    [ "$got" = "$sha" ] || { echo "sha256 mismatch"; exit 4; }
    mv "$tmp" "$ARC/$name"
    trap - EXIT
    echo "ok $got"
    ;;
  prune)
    [[ ${name:-} =~ ^[0-9]{8}T[0-9]{6}Z$ && -z ${sha:-} ]] || { echo "bad arguments"; exit 2; }
    python3 "$BASE/prune.py" "$ARC" --protect "$name"
    ;;
  *)
    echo "not allowed"
    exit 2
    ;;
esac
