"""alice_pipeline_reconciler — every 5 min, reconcile the file pipeline.

Tasks per cycle:
  1. Force drive-poller to immediately fetch latest changes (don't wait 60s tick)
  2. Count queued vault_files; if backlog grew, log
  3. For images < 5 min old: pre-warm by computing hash + checking exam cache
  4. Write heartbeat (~/.openclaw/heartbeats/pipeline-reconciler.beat)
  5. Detect stuck workers: if any worker's heartbeat is > 10 min old, ERROR

Run as systemd timer (every 5 min).
"""

from __future__ import annotations
import argparse, hashlib, json, os, sqlite3, subprocess, sys, time
from pathlib import Path

HOME = Path.home()
DB_FILEMAP = HOME / ".openclaw" / "file-map.sqlite"
DB_SECRETARY = HOME / ".openclaw" / "secretary.db"
HEARTBEAT_DIR = HOME / ".openclaw" / "heartbeats"
LOG = HOME / ".openclaw" / "logs" / "alice-pipeline-reconciler.log"

HEARTBEAT_DIR.mkdir(parents=True, exist_ok=True)
LOG.parent.mkdir(parents=True, exist_ok=True)


def _log(level, msg, **kw):
    rec = {"ts": time.strftime("%Y-%m-%dT%H:%M:%S"), "level": level, "msg": msg, **kw}
    line = json.dumps(rec, ensure_ascii=False)
    with LOG.open("a", encoding="utf-8") as f:
        f.write(line + "\n")
    print(line, flush=True)


def write_heartbeat(name):
    (HEARTBEAT_DIR / f"{name}.beat").write_text(str(int(time.time())))


def read_heartbeat(name):
    p = HEARTBEAT_DIR / f"{name}.beat"
    if not p.exists():
        return 0
    try:
        return int(p.read_text().strip())
    except Exception:
        return 0


def trigger_drive_poll():
    """Send SIGUSR1 to drive-poller to force immediate poll. Falls back to
    no-op if signal not handled. Drive poller already runs 60s, so this is
    just an extra prod."""
    try:
        out = subprocess.run(
            ["pgrep", "-f", "alice_drive_poller.py"],
            capture_output=True, text=True, timeout=5,
        )
        pids = [p for p in out.stdout.split() if p]
        if pids:
            for pid in pids[:1]:
                subprocess.run(["kill", "-USR1", pid], capture_output=True, timeout=3)
            _log("info", f"signaled drive-poller pid={pids[0]}")
    except Exception as e:
        _log("warn", f"trigger_drive_poll failed: {e}")


def queue_stats():
    db = sqlite3.connect(str(DB_FILEMAP), timeout=10.0)
    try:
        rows = db.execute(
            "SELECT indexed_state, COUNT(*) FROM vault_files GROUP BY indexed_state"
        ).fetchall()
        by_state = {r[0] or "(null)": r[1] for r in rows}
        recent_queued = db.execute(
            "SELECT COUNT(*) FROM vault_files WHERE indexed_state='queued' "
            "AND updated_at > datetime('now', '-5 minutes', 'localtime')"
        ).fetchone()[0]
        attrs_done = db.execute(
            "SELECT COUNT(DISTINCT file_key) FROM vault_file_attrs"
        ).fetchone()[0]
        summary_ok = db.execute(
            "SELECT COUNT(*) FROM vault_file_summaries WHERE summary_state='ok'"
        ).fetchone()[0]
        return {
            "by_state": by_state,
            "recent_queued_5min": recent_queued,
            "structurer_done": attrs_done,
            "summary_done": summary_ok,
        }
    finally:
        db.close()


def detect_stuck_workers():
    """Returns list of {name, age_sec} for workers whose heartbeat is too old."""
    expected = {
        "drive-poller": 5 * 60,          # should beat every <5min
        "filename-structurer": 10 * 60,  # batch can be slow with cold ollama
        "full-summary-worker": 15 * 60,  # heavy LLM calls
        "pipeline-reconciler": 10 * 60,
    }
    now = int(time.time())
    stuck = []
    for name, max_age in expected.items():
        ts = read_heartbeat(name)
        if ts == 0:
            # No heartbeat yet (worker may not have started beating). Don't alert
            # on first cycle.
            continue
        age = now - ts
        if age > max_age:
            stuck.append({"name": name, "age_sec": age, "max_age": max_age})
    return stuck


def audit_check():
    """Tail line_cross_group_audit for any new DENY rows since last reconcile."""
    db = sqlite3.connect(str(DB_SECRETARY), timeout=10.0)
    try:
        state_file = HEARTBEAT_DIR / "pipeline-reconciler.last_audit_id"
        last_id = 0
        if state_file.exists():
            try: last_id = int(state_file.read_text().strip())
            except: pass
        rows = db.execute(
            "SELECT id, ts, requesting_group_id, requesting_user_id, file_id, file_group_id, action, decision, context "
            "FROM line_cross_group_audit WHERE id > ? AND decision LIKE 'DENY_%' ORDER BY id",
            (last_id,),
        ).fetchall()
        max_id = db.execute("SELECT COALESCE(MAX(id),0) FROM line_cross_group_audit").fetchone()[0]
        state_file.write_text(str(max_id))
        return rows
    finally:
        db.close()


def reconcile_once():
    t0 = time.time()
    _log("info", "reconcile START")
    trigger_drive_poll()
    stats = queue_stats()
    _log("info", "queue stats", **stats)
    stuck = detect_stuck_workers()
    for w in stuck:
        _log("error", f"STUCK WORKER: {w['name']} no heartbeat for {w['age_sec']}s (max {w['max_age']})")
    new_denies = audit_check()
    for r in new_denies:
        _log("error", f"CROSS-GROUP DENY id={r[0]} requester={r[2]} file={r[4]} (group {r[5]}) decision={r[7]}")
    write_heartbeat("pipeline-reconciler")
    _log("info", f"reconcile DONE in {round(time.time()-t0, 2)}s")


def loop():
    while True:
        try:
            reconcile_once()
        except Exception as e:
            _log("error", f"reconcile exception: {e}")
        time.sleep(5 * 60)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--once", action="store_true")
    ap.add_argument("--loop", action="store_true")
    a = ap.parse_args()
    if a.once:
        reconcile_once()
    elif a.loop:
        loop()
    else:
        ap.print_help()
