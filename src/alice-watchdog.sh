#!/usr/bin/env bash
# alice-watchdog v2 — local model stack keeper.
#
# Per-service config: probe URL, restart command, grace period.
# Grace period = seconds after a restart during which probes are skipped
# entirely (model cold-start can take minutes).
#
# Defaults:
#   gateway     grace=60s   cooldown=120s
#   cloudflared grace=30s   cooldown=60s
#   ollama      grace=30s   cooldown=60s
#   vllm        grace=600s  cooldown=720s    (Qwen2.5-VL 7B cold start ~5-7 min)

set -uo pipefail

LOG_DIR="${HOME}/.openclaw/logs"
LOG_FILE="${LOG_DIR}/alice-watchdog.log"
STATE_DIR="${HOME}/.openclaw/watchdog"
mkdir -p "$LOG_DIR" "$STATE_DIR"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

CYCLE_SECONDS=30
MISS_THRESHOLD=2
RESTART_LIMIT_PER_HOUR=5
RESTART_WINDOW=$((60 * 60))

log() {
  local level="$1"; shift
  local line; line="$(date -Iseconds) [$level] $*"
  printf '%s\n' "$line"            # systemd captures stdout to .stdout.log
  printf '%s\n' "$line" >> "$LOG_FILE"
}

state_get() { cat "$STATE_DIR/$1" 2>/dev/null || echo 0; }
state_set() { echo "$2" > "$STATE_DIR/$1"; }
state_append_ts() { echo "$(date +%s)" >> "$STATE_DIR/$1.attempts"; }
state_recent_attempts() {
  local f="$STATE_DIR/$1.attempts"
  [[ -f "$f" ]] || { echo 0; return; }
  local cutoff=$(( $(date +%s) - RESTART_WINDOW ))
  awk -v c="$cutoff" '$1 >= c' "$f" > "$f.tmp" && mv "$f.tmp" "$f"
  wc -l < "$f"
}

probe_http() {
  local code
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time "${2:-3}" "$1" 2>/dev/null || echo 000)
  [[ "$code" == "200" ]]
}


# ----- schema integrity: detect missing tables / unexpected drops -----
check_schema_integrity() {
  local db="$HOME/.openclaw/secretary.db"
  [[ -f "$db" ]] || return 0
  local missing=""
  for t in tenants oauth_pending_states line_groups line_group_members line_group_files line_cross_group_audit combo_packs; do
    if ! sqlite3 "$db" ".schema $t" 2>/dev/null | grep -q "CREATE TABLE"; then
      missing="$missing $t"
    fi
  done
  if [[ -n "$missing" ]]; then
    log ERROR "SCHEMA INTEGRITY: missing tables in secretary.db:$missing"
  fi
}

# ----- combo_pack growth log: useful for observing self-bootstrapping rate -----
log_combo_pack_growth() {
  local db="$HOME/.openclaw/secretary.db"
  [[ -f "$db" ]] || return 0
  local total; total=$(sqlite3 "$db" "SELECT COUNT(*) FROM combo_packs;" 2>/dev/null || echo 0)
  local hits; hits=$(sqlite3 "$db" "SELECT COALESCE(SUM(hit_count),0) FROM combo_packs;" 2>/dev/null || echo 0)
  local last_total; last_total=$(state_get "combo.last_total")
  if [[ "$total" != "$last_total" ]]; then
    log INFO "combo_packs: total=$total cumulative_hits=$hits (was $last_total)"
    state_set "combo.last_total" "$total"
  fi
}

# ----- chat latency probe: catch slow LLM (model churn / lost VRAM) -----
check_chat_latency() {
  local now; now=$(date +%s)
  local last; last=$(state_get "chat_probe.last_run")
  if (( now - last < 300 )); then return 0; fi
  state_set "chat_probe.last_run" "$now"
  local t0_ns; t0_ns=$(date +%s%N)
  local code; code=$(curl -s -o /tmp/.alice-chat-probe -w '%{http_code}' --max-time 10 \
    -X POST http://localhost:11434/api/generate \
    -d '{"model":"qwen2.5:7b","prompt":".","stream":false,"keep_alive":"24h","options":{"num_predict":1}}' \
    2>/dev/null || echo 000)
  local t1_ns; t1_ns=$(date +%s%N)
  local ms=$(( (t1_ns - t0_ns) / 1000000 ))
  if [[ "$code" != "200" ]]; then
    log ERROR "CHAT PROBE: ollama returned $code (ms=$ms)"
    return 1
  fi
  if (( ms > 5000 )); then
    log ERROR "CHAT PROBE SLOW: ollama took ${ms}ms (>5s). Likely model churn."
    curl -s -X POST http://localhost:11434/api/generate \
      -d '{"model":"qwen2.5:7b","prompt":".","stream":false,"keep_alive":"24h"}' > /dev/null 2>&1 &
    log INFO "  -> re-warmed qwen2.5:7b with keep_alive=24h"
  elif (( ms > 2000 )); then
    log WARN "chat probe ${ms}ms (above target 2s)"
  fi
}

# ----- heartbeat freshness: detect workers that are 'active' but actually stuck -----
check_worker_heartbeats() {
  local hbdir="$HOME/.openclaw/heartbeats"
  [[ -d "$hbdir" ]] || return 0
  local now; now=$(date +%s)
  declare -A MAX_AGE=(
    [filename-structurer]=1800       # 15 min
    [drive-poller]=300              # 5 min
    [pipeline-reconciler]=600       # 10 min
  )
  for name in "${!MAX_AGE[@]}"; do
    local f="$hbdir/$name.beat"
    [[ -f "$f" ]] || continue
    local ts; ts=$(cat "$f" 2>/dev/null || echo 0)
    local age=$((now - ts))
    if (( age > ${MAX_AGE[$name]} )); then
      log ERROR "STUCK: $name no heartbeat for ${age}s (max ${MAX_AGE[$name]}s)"
      # try to restart it
      systemctl --user restart "alice-$name.service" 2>/dev/null
      log WARN "$name restarted due to stuck heartbeat"
    fi
  done
}

# ----- queue backlog: alert if queued items not shrinking -----
check_queue_backlog() {
  local db="$HOME/.openclaw/file-map.sqlite"
  [[ -f "$db" ]] || return 0
  local now; now=$(date +%s)
  local last_warn; last_warn=$(state_get "queued.last_warn")
  # Only warn once per hour to avoid log spam.
  if (( now - last_warn < 3600 )); then return 0; fi
  local queued; queued=$(sqlite3 "$db" "SELECT COUNT(*) FROM vault_files WHERE indexed_state='queued'" 2>/dev/null || echo 0)
  local last; last=$(state_get "queued.last")
  local delta=$((queued - last))
  if (( queued > 50000 )) && (( last > 0 )) && (( delta > -100 )); then
    log WARN "QUEUE BACKLOG: vault_files queued=$queued ($delta since last hourly check)"
    state_set "queued.last_warn" "$now"
  fi
  state_set "queued.last" "$queued"
}

# ----- security audit: tail line_cross_group_audit for new DENY rows -----
check_cross_group_audit() {
  local db="$HOME/.openclaw/secretary.db"
  [[ -f "$db" ]] || return 0
  local last; last=$(state_get "audit.last_id")
  local cur; cur=$(sqlite3 "$db" "SELECT COALESCE(MAX(id),0) FROM line_cross_group_audit;" 2>/dev/null || echo 0)
  if [[ "$cur" == "$last" ]]; then return 0; fi
  # New rows since last_id. Pull only DENY_* ones (ALLOW is normal).
  local new_denies
  new_denies=$(sqlite3 "$db"     "SELECT id, datetime(ts,'unixepoch','+8 hours'), requesting_group_id, requesting_user_id,      file_id, file_group_id, action, decision, context      FROM line_cross_group_audit WHERE id > $last AND decision LIKE 'DENY_%' ORDER BY id;" 2>/dev/null)
  if [[ -n "$new_denies" ]]; then
    while IFS='|' read -r id at rgid ruid fid fgid action decision ctx; do
      [[ -z "$id" ]] && continue
      log ERROR "CROSS-GROUP DENY id=$id at=$at requester=${rgid:-(none)}/${ruid:-(none)} file=${fid:-(none)} (belongs to ${fgid:-(none)}) action=$action reason=$decision ctx='${ctx}'"
    done <<< "$new_denies"
  fi
  state_set "audit.last_id" "$cur"
}


# ----- restart actions -----
restart_systemd_user()   { systemctl --user restart "$1" >>"$LOG_FILE" 2>&1; }
restart_systemd_system() { sudo -n systemctl restart "$1" >>"$LOG_FILE" 2>&1; }
restart_vllm() {
  pkill -9 -f 'vllm serve.*Qwen2.5-VL' 2>/dev/null || true
  sleep 3
  nohup "$HOME/launch-qwen25vl-8001.sh" > "$HOME/vllm-qwen-vl.log" 2>&1 &
  local pid=$!
  echo "$pid" > "$HOME/qwen25vl-8001.pid"
  log INFO "vllm relaunched pid=$pid (10min grace before next probe)"
}

# ----- core check + heal with grace period -----
# args: name probe_cmd_str restart_fn grace_seconds cooldown_seconds
check_and_heal() {
  local name="$1"
  local probe_cmd="$2"
  local restart_fn="$3"
  local grace="$4"
  local cooldown="$5"
  local now; now=$(date +%s)

  # In grace period? skip entirely.
  local grace_until; grace_until=$(state_get "${name}.grace_until")
  if (( now < grace_until )); then
    # Reset miss counter during grace (otherwise we'd accumulate phantom misses).
    state_set "${name}.miss" 0
    return 0
  fi

  if eval "$probe_cmd"; then
    local prior; prior=$(state_get "${name}.miss")
    if [[ "$prior" != "0" ]]; then
      log INFO "$name recovered (was missing $prior cycles)"
      state_set "${name}.miss" 0
    fi
    return 0
  fi

  local miss; miss=$(state_get "${name}.miss")
  miss=$((miss + 1))
  state_set "${name}.miss" "$miss"
  log WARN "$name probe failed (miss=$miss/$MISS_THRESHOLD)"

  (( miss < MISS_THRESHOLD )) && return 1

  local last_restart; last_restart=$(state_get "${name}.last_restart")
  if (( now - last_restart < cooldown )); then
    log INFO "$name cooldown ($((now - last_restart))s / ${cooldown}s); skipping restart"
    return 1
  fi

  local recent; recent=$(state_recent_attempts "$name")
  if (( recent >= RESTART_LIMIT_PER_HOUR )); then
    log ERROR "$name HIT LIMIT ($recent restarts/hr); manual intervention needed"
    return 1
  fi

  log WARN "$name RESTARTING (attempt $((recent + 1)) this hour, grace=${grace}s)"
  state_set "${name}.last_restart" "$now"
  state_set "${name}.grace_until" "$((now + grace))"
  state_set "${name}.miss" 0
  state_append_ts "$name"
  $restart_fn
}

# ----- main -----
log INFO "alice-watchdog v2 starting (cycle=${CYCLE_SECONDS}s threshold=${MISS_THRESHOLD})"

while true; do
  check_and_heal "gateway" \
    'probe_http http://localhost:18789/health 3' \
    'restart_systemd_user alice-openclaw-gateway.service' \
    60 120

  check_and_heal "cloudflared" \
    'probe_http https://<your-public-host>/health 6' \
    'restart_systemd_user alice-cloudflared.service' \
    90 180

  check_and_heal "ollama" \
    'probe_http http://localhost:11434/api/tags 3' \
    'restart_systemd_system ollama.service' \
    30 60

  check_and_heal "file-map-service" \
    'probe_http http://localhost:8787/health 3' \
    'restart_systemd_user alice-file-map-service.service' \
    30 60

  check_and_heal "filename-structurer" \
    'sqlite3 ~/.alice-agi/file-map.sqlite "SELECT 1 FROM vault_file_attrs LIMIT 1" >/dev/null 2>&1 && systemctl --user is-active alice-filename-structurer.service | grep -q active' \
    'restart_systemd_user alice-filename-structurer.service' \
    30 60

  check_and_heal "full-summary-worker" \
    'systemctl --user is-active alice-full-summary-worker.service | grep -q active' \
    'restart_systemd_user alice-full-summary-worker.service' \
    30 60

  check_and_heal "drive-poller" \
    'systemctl --user is-active alice-drive-poller.service | grep -q active' \
    'restart_systemd_user alice-drive-poller.service' \
    30 60

  if [[ -f "$HOME/qwen25vl-8001.pid" ]]; then
    check_and_heal "vllm-qwen-vl" \
      'probe_http http://localhost:8001/v1/models 4' \
      'restart_vllm' \
      600 720
  fi

  # Security: tail cross-group audit table for DENY_* rows
  check_cross_group_audit

  # Schema integrity (every cycle, ~1ms)
  check_schema_integrity

  # combo_pack growth observability
  log_combo_pack_growth

  # Heartbeat freshness — catches "active but stuck" workers
  check_worker_heartbeats

  # Queue backlog detection
  check_queue_backlog

  # Chat latency probe (every 5 min, auto re-warm)
  check_chat_latency

  sleep "$CYCLE_SECONDS"
done
