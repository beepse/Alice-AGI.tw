# alice-watchdog

Keeps the LINE-facing AI stack alive on GX10.

Monitors 4 services every 30s. If a service fails 2 probes in a row,
restarts it via the right mechanism (systemd user, systemd system, or
direct relaunch). Anti-flap: cooldown between restarts, hourly cap,
post-restart grace period so cold-start models aren't killed mid-boot.

## Watched services

| Service        | Probe                                  | Grace  | Cooldown | Restart                                     |
|----------------|----------------------------------------|--------|----------|---------------------------------------------|
| gateway        | http://localhost:18789/health          |   60s  |   120s   | systemctl --user restart alice-openclaw-gateway |
| cloudflared    | https://<your-public-host>/health          |   30s  |    60s   | systemctl --user restart alice-cloudflared  |
| ollama         | http://localhost:11434/api/tags        |   30s  |    60s   | sudo -n systemctl restart ollama            |
| vllm-qwen-vl   | http://localhost:8001/v1/models        |  600s  |   720s   | pkill + ~/launch-qwen25vl-8001.sh           |

vLLM is OPTIONAL. The watchdog only probes it when `~/qwen25vl-8001.pid` exists.
Remove that file to disable vLLM monitoring (e.g. when you stop the model on
purpose to free GPU).

## Anti-flap rules

- `MISS_THRESHOLD = 2`: need 2 consecutive failed probes before restart (single
  network blip ignored).
- `cooldown`: minimum seconds between restart attempts of the same service.
- `grace`: after restart, probes are SKIPPED entirely for this long. Critical
  for vLLM whose cold start can take ~6 min. Without grace, watchdog would
  see the still-booting model as down and kill it on the next cycle.
- `RESTART_LIMIT_PER_HOUR = 5`: after 5 restart attempts in a rolling hour,
  the service is left alone and an ERROR is logged. Manual intervention required.

## Files

- `./alice-watchdog.sh` — the script
- `<HOME>/.config/systemd/user/alice-watchdog.service` — systemd unit
- `~/.alice-agi/logs/alice-watchdog.log` — main log (human-readable)
- `~/.alice-agi/logs/alice-watchdog.stdout.log` — systemd-captured stdout (dup of main)
- `~/.alice-agi/watchdog/` — per-service state files
  - `<name>.miss`         — current consecutive miss count
  - `<name>.last_restart` — epoch of last restart
  - `<name>.grace_until`  — epoch when probing resumes
  - `<name>.attempts`     — append-only log of restart timestamps (for hourly cap)

## Operations

```bash
# status
systemctl --user status alice-watchdog.service

# logs (live)
tail -f ~/.openclaw/logs/alice-watchdog.log

# restart watchdog itself
systemctl --user restart alice-watchdog.service

# stop / disable
systemctl --user disable --now alice-watchdog.service

# reset all state (e.g. after debugging)
rm -rf ~/.openclaw/watchdog/*

# pause vLLM monitoring (when intentionally shutting it down)
systemctl --user stop alice-watchdog.service
pkill -f 'vllm serve.*Qwen2.5-VL'
rm ~/qwen25vl-8001.pid
systemctl --user start alice-watchdog.service
```

## Recent changes

### v2 (2026-05-26)
- Added per-service `grace` parameter. vLLM cold start (~6 min) was getting
  killed by the next probe cycle, leading to permanent restart loops.
  Now: vllm grace=600s, ample headroom.
- `MISS_THRESHOLD` constant, configurable.
- Hourly restart cap (5/hour) with explicit ERROR when hit.
- State files survive watchdog restart (in `~/.openclaw/watchdog/`).
- Always sets `XDG_RUNTIME_DIR` so `systemctl --user` works.

### v1 (2026-05-26, replaced same day)
- First version. Lacked grace period, so vLLM cold start triggered infinite
  restart loop (12 races in 5 min). Replaced before going to production.

### previous (pre-2026-05-26, defunct)
- `alice-live-watchdog.log` shows an older watchdog that ran until 2026-05-25
  and only monitored gateway + cloudflared. The script itself is gone.
  Replaced by this one.

## Future

- Optional: probe a real LINE webhook round-trip (currently we trust that
  <your-public-host>/health == LINE pipeline healthy, since LINE → cloudflared →
  gateway is one path).
- Optional: alert to user via LINE/email when RESTART_LIMIT_PER_HOUR is hit
  (currently only logs ERROR locally).
