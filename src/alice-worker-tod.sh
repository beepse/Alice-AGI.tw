#!/usr/bin/env bash
# alice-worker-tod.sh — time-of-day aware wrapper.
#
# Peak hours (08:00-21:59 Asia/Taipei):
#   - run with throttle args (1 worker, slow batches, low priority)
#   - die at 22:00 so systemd restarts in offpeak mode
#
# Off-peak (22:00-07:59):
#   - run with full-speed args (4 workers, tight batches)
#   - die at 08:00 so systemd restarts throttled
#
# Usage:
#   alice-worker-tod.sh <worker.py> <peak-args...> -- <offpeak-args...>

set -uo pipefail

DRY_RUN=0
if [[ "${1:-}" == "--dry-run" ]]; then DRY_RUN=1; shift; fi
WORKER="$1"; shift

# Split args at "--"
PEAK_ARGS=()
OFFPEAK_ARGS=()
mode_seen_sep=0
for a in "$@"; do
  if [[ "$a" == "--" ]]; then mode_seen_sep=1; continue; fi
  if (( mode_seen_sep == 0 )); then PEAK_ARGS+=("$a"); else OFFPEAK_ARGS+=("$a"); fi
done

HOUR=$(TZ=Asia/Taipei date +%H)
HOUR=$((10#$HOUR))
NOW=$(date +%s)

if (( HOUR >= 22 )) || (( HOUR < 8 )); then
  MODE="offpeak"
  # next 08:00 boundary
  if (( HOUR >= 22 )); then
    TARGET=$(TZ=Asia/Taipei date -d "tomorrow 08:00" +%s)
  else
    TARGET=$(TZ=Asia/Taipei date -d "today 08:00" +%s)
  fi
  ARGS=("${OFFPEAK_ARGS[@]}")
  NICE=0
else
  MODE="peak"
  TARGET=$(TZ=Asia/Taipei date -d "today 22:00" +%s)
  ARGS=("${PEAK_ARGS[@]}")
  NICE=19
fi

REMAIN=$(( TARGET - NOW ))
HH=$((REMAIN/3600)); MM=$(((REMAIN%3600)/60))

echo "[tod-wrapper] mode=$MODE  hour=$HOUR  switches in ${HH}h${MM}m  args=${ARGS[*]}"

if (( DRY_RUN == 1 )); then
  exit 0
fi

# Apply Nice priority
renice -n "$NICE" $$ >/dev/null 2>&1 || true
if (( NICE > 0 )); then
  ionice -c 3 -p $$ 2>/dev/null || true
fi

# Run the worker with timeout = remaining seconds until boundary.
# When timeout fires, process exits, systemd Restart=always brings it back
# and re-evaluates mode.
exec timeout --signal=TERM --kill-after=30 "$REMAIN" python3 "$WORKER" "${ARGS[@]}"
