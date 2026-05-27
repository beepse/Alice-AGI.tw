"""alice_filename_structurer — off-peak batch worker that parses filenames
into structured fields using Qwen 3.6 35B via Ollama. Writes to a new
vault_file_attrs (EAV) table in file-map.sqlite.

Filenames in this corpus carry massive structured info by convention
(date, doc_type, project, county, lot_no, company, person, capacity, ...).
Pre-computing these turns fuzzy search into SQL WHERE, hitting ms latency.

Run modes:
  --once          process up to BATCH_SIZE files then exit
  --loop          process forever (run as systemd service)
  --stats         print stats and exit
"""

from __future__ import annotations
import argparse, json, re, sqlite3, sys, time, urllib.request
from pathlib import Path

DB = Path.home() / ".openclaw" / "file-map.sqlite"
OLLAMA_URL = "http://localhost:11434/api/chat"
MODEL = "qwen2.5:7b"
BATCH_SIZE = 50
SLEEP_BETWEEN_BATCH = 2.0
LOG = Path.home() / ".openclaw" / "logs" / "alice-filename-structurer.log"

PROMPT_TMPL = """你是檔案命名解析器。給你一個檔名（通常為台灣公司/政府文件），抽出結構化欄位回 JSON。

可用欄位（每個都選填，沒有就不要出現）：
- "date"          (YYYY-MM-DD; 民國年要轉西元，例如 1130704 → 2024-07-04)
- "doc_type"      (函/通知/契約/評選須知/檢驗項目/身分證/單線圖/外標封/...)
- "seq_no"        (檔案前綴序號如 01, 022 → 字串)
- "project"       (案件/工程名稱，例如 太陽光電、苑中、龜洞段)
- "site"          (地點名稱，例如 大湖國小、大內、屏東縣內埔鄉)
- "authority"     (機關，例如 經濟部、勞保局、台電、新竹高工)
- "company"       (公司，例如 大略國際控股)
- "person"        (人名，例如 張右坪、妍安)
- "county"        (縣市)
- "township"      (鄉鎮市區)
- "section"       (地段，例如 三義段一小段)
- "lot_no"        (地號，例如 189~191)
- "capacity"      (容量，例如 140.16KW)
- "period_start"  (期間起，YYYY-MM-DD)
- "period_end"    (期間迄，YYYY-MM-DD)
- "action"        (動作，例如 開會通知、查核、申請、公證)
- "status"        (狀態，例如 已完工、農變、執行中)

規則：
- 只輸出 JSON 物件，不要任何說明文字、不要 markdown fence
- 確定的欄位才填，模糊的不填
- 數字、年份要正規化（民國轉西元）

檔名：%s
"""

# Patterns for民國年 → 西元年 fallback (in case LLM misses)
ROC_DATE = re.compile(r"\b(1[0-3]\d)(\d{2})(\d{2})\b")


def _ensure_schema():
    db = sqlite3.connect(str(DB), timeout=10.0)
    db.execute("""CREATE TABLE IF NOT EXISTS vault_file_attrs (
        file_key TEXT NOT NULL,
        attr_name TEXT NOT NULL,
        attr_value TEXT,
        confidence REAL DEFAULT 1.0,
        extracted_at INTEGER NOT NULL DEFAULT (unixepoch()),
        extractor TEXT,
        PRIMARY KEY (file_key, attr_name)
    )""")
    db.execute("CREATE INDEX IF NOT EXISTS idx_vfa_attr_val ON vault_file_attrs(attr_name, attr_value)")
    db.execute("CREATE INDEX IF NOT EXISTS idx_vfa_file ON vault_file_attrs(file_key)")
    db.commit()
    db.close()


_ensure_schema()


HEARTBEAT = Path.home() / '.openclaw' / 'heartbeats' / 'filename-structurer.beat'

def _log(msg):
    LOG.parent.mkdir(parents=True, exist_ok=True)
    with LOG.open("a", encoding="utf-8") as f:
        f.write(f"{time.strftime('%Y-%m-%dT%H:%M:%S')} {msg}\n")

def _heartbeat():
    HEARTBEAT.parent.mkdir(parents=True, exist_ok=True)
    HEARTBEAT.write_text(str(int(time.time())))


def _ollama_chat(prompt, timeout=60):
    body = {
        "model": MODEL,
        "messages": [{"role": "user", "content": prompt}],
        "stream": False,
        "options": {"temperature": 0.1, "num_predict": 800},
        "format": "json",
    }
    req = urllib.request.Request(
        OLLAMA_URL,
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        resp = json.loads(r.read())
    return resp.get("message", {}).get("content", "").strip()


def parse_one(filename: str) -> dict:
    """Return parsed attrs dict for one filename. Empty dict on failure."""
    prompt = PROMPT_TMPL % filename
    try:
        text = _ollama_chat(prompt)
        # Strip fencing if any
        text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text, flags=re.MULTILINE).strip()
        attrs = json.loads(text)
        if not isinstance(attrs, dict):
            return {}
        # Sanitize: drop empty values, ensure str
        return {k: str(v).strip() for k, v in attrs.items() if v not in (None, "", [])}
    except Exception as e:
        _log(f"parse_one FAIL '{filename}': {e}")
        return {}


class FilenameStructurer:
    def __init__(self):
        pass

    def pending_count(self) -> int:
        db = sqlite3.connect(str(DB), timeout=10.0)
        n = db.execute(
            "SELECT COUNT(*) FROM vault_files vf LEFT JOIN ("
            "  SELECT DISTINCT file_key FROM vault_file_attrs"
            ") va ON vf.file_key = va.file_key WHERE va.file_key IS NULL"
        ).fetchone()[0]
        db.close()
        return n

    def done_count(self) -> int:
        db = sqlite3.connect(str(DB), timeout=10.0)
        n = db.execute("SELECT COUNT(DISTINCT file_key) FROM vault_file_attrs").fetchone()[0]
        db.close()
        return n

    def _next_batch(self, n=BATCH_SIZE):
        db = sqlite3.connect(str(DB), timeout=10.0)
        rows = db.execute(
            "SELECT vf.file_key, vf.name FROM vault_files vf LEFT JOIN ("
            "  SELECT DISTINCT file_key FROM vault_file_attrs"
            ") va ON vf.file_key = va.file_key WHERE va.file_key IS NULL "
            "AND vf.name IS NOT NULL AND length(vf.name) > 2 "
            "ORDER BY vf.indexed_at DESC LIMIT ?",
            (n,),
        ).fetchall()
        db.close()
        return rows

    def process_batch(self, n=BATCH_SIZE) -> int:
        batch = self._next_batch(n)
        if not batch:
            return 0
        ok_count = 0
        for file_key, name in batch:
            sleep_between = getattr(__builtins__, 'ALICE_SLEEP_BETWEEN', 0.0)
            if sleep_between > 0:
                time.sleep(sleep_between)
            try: _heartbeat()
            except: pass
            attrs = parse_one(name)
            # Open fresh connection per file, commit immediately, close.
            # This keeps the SQLite write lock window <100ms so other writers
            # (paginator, combo_pack miner) don't pile up.
            db = sqlite3.connect(str(DB), timeout=10.0)
            try:
                if not attrs:
                    db.execute(
                        "INSERT OR REPLACE INTO vault_file_attrs(file_key, attr_name, attr_value, extractor) "
                        "VALUES (?, '_parse_failed', '1', ?)",
                        (file_key, MODEL),
                    )
                else:
                    for k, v in attrs.items():
                        db.execute(
                            "INSERT OR REPLACE INTO vault_file_attrs(file_key, attr_name, attr_value, extractor) "
                            "VALUES (?, ?, ?, ?)",
                            (file_key, k, v, MODEL),
                        )
                    ok_count += 1
                db.commit()
            finally:
                db.close()
        _log(f"batch processed: {len(batch)} files, {ok_count} parsed ok")
        return len(batch)

    def loop(self, sleep_sec=SLEEP_BETWEEN_BATCH):
        _log("loop START")
        try:
            while True:
                processed = self.process_batch()
                _heartbeat()
                if processed == 0:
                    _log("queue empty, sleeping 5min")
                    time.sleep(300)
                else:
                    time.sleep(sleep_sec)
        except KeyboardInterrupt:
            _log("loop INTERRUPTED")


def cmd_stats():
    s = FilenameStructurer()
    print(f"pending : {s.pending_count():>8}")
    print(f"done    : {s.done_count():>8}")


def cmd_once():
    s = FilenameStructurer()
    print(f"before: pending={s.pending_count()} done={s.done_count()}")
    n = s.process_batch()
    print(f"processed {n} files")
    print(f"after:  pending={s.pending_count()} done={s.done_count()}")


def cmd_loop():
    s = FilenameStructurer()
    s.loop()


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--stats", action="store_true")
    ap.add_argument("--once", action="store_true")
    ap.add_argument("--loop", action="store_true")
    ap.add_argument("--sleep-between-files", type=float, default=0.0, help="seconds to sleep between each file (peak throttle)")
    args = ap.parse_args()
    import builtins
    builtins.ALICE_SLEEP_BETWEEN = args.sleep_between_files
    if args.stats:
        cmd_stats()
    elif args.once:
        cmd_once()
    elif args.loop:
        cmd_loop()
    else:
        cmd_stats()
