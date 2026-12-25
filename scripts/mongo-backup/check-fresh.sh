#!/usr/bin/env bash
# Missed-run check, from cron on VM3 (independent of VM1's cron).
# Alerts when the newest complete backup set on VM3 is older than 26 h, dated in the future, or there is none.
# Alerts go through bk.cjs (cms on VM2 first, then ums on VM1), so this check does not need VM1.
# Exit 0 only when fresh; 1 = alert delivered; 2 = alert could NOT be delivered.
set -euo pipefail
BASE=${BASE:-/root/tg-archives/mongo-full}
export BASE
newest=$(ls -1 "$BASE/archives" 2> /dev/null | grep -E '^tgclients-[0-9]{8}T[0-9]{6}Z\.manifest\.json$' | sort | tail -n 1 || true)
if [ -z "$newest" ]; then
  node "$BASE/bk.cjs" alert "❌ No database backup found on VM3. Check the backup job on VM1." || exit 2
  exit 1
fi
s=${newest#tgclients-}; s=${s%%.*}
t=$(date -u -d "${s:0:4}-${s:4:2}-${s:6:2} ${s:9:2}:${s:11:2}:${s:13:2}" +%s)
age_s=$(( $(date +%s) - t ))
age_h=$(( age_s / 3600 ))
if [ "$age_s" -lt -3600 ]; then
  node "$BASE/bk.cjs" alert "$(printf '❌ Database backup check: the newest copy on VM3 is dated in the future (%s UTC).\nCheck the clocks on VM1 and VM3, and the backup folder on VM3.' "$s")" || exit 2
  exit 1
fi
if [ "$age_h" -ge 26 ]; then
  node "$BASE/bk.cjs" alert "$(printf '❌ Last night\047s database backup is missing.\nNewest copy: %s IST (%s hours old). Check the backup job on VM1.' "$(TZ=Asia/Kolkata date -d "@$t" '+%d %b %Y, %I:%M %p')" "$age_h")" || exit 2
  exit 1
fi
echo "fresh: $newest (${age_h}h)"
