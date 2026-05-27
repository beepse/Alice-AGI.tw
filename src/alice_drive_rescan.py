"""alice_drive_rescan — full Drive corpus rescan, one-shot batch.

Walks every shared drive + My Drive, calls files.list(), upserts vault_files.
For new files, marks indexed_state='queued' so full-summary-worker picks them up.

Usage:
  alice_drive_rescan.py --stats       show counts
  alice_drive_rescan.py --shared      rescan shared drives only
  alice_drive_rescan.py --mydrive     rescan My Drive only
  alice_drive_rescan.py --all         rescan everything
"""
from __future__ import annotations
import argparse, json, os, sqlite3, sys, time
from pathlib import Path

HOME = Path.home()
DB_SECRETARY = HOME / ".openclaw" / "secretary.db"
DB_FILEMAP = HOME / ".openclaw" / "file-map.sqlite"
LOG = HOME / ".openclaw" / "logs" / "alice-drive-rescan.log"
OWNER_EMAIL = "<owner-email>"
SETUP_WIZARD = HOME / "openclaw-extensions" / "secretary" / "scripts" / "setup-wizard.sh"


def _log(level, msg, **kw):
    LOG.parent.mkdir(parents=True, exist_ok=True)
    rec = {"ts": time.strftime("%Y-%m-%dT%H:%M:%S"), "level": level, "msg": msg, **kw}
    line = json.dumps(rec, ensure_ascii=False)
    with LOG.open("a", encoding="utf-8") as f:
        f.write(line + "\n")
    print(line, flush=True)


def _load_creds():
    cid = os.environ.get("GOOGLE_CLIENT_ID")
    csec = os.environ.get("GOOGLE_CLIENT_SECRET")
    if not cid or not csec:
        raise RuntimeError("GOOGLE_CLIENT_ID/SECRET missing from env")
    db = sqlite3.connect(str(DB_SECRETARY))
    row = db.execute(
        "SELECT google_access_token, google_refresh_token FROM tenants WHERE google_email = ?",
        (OWNER_EMAIL,),
    ).fetchone()
    db.close()
    if not row:
        raise RuntimeError(f"no tenant for {OWNER_EMAIL}")
    from google.oauth2.credentials import Credentials
    return Credentials(
        token=row[0],
        refresh_token=row[1],
        token_uri="https://oauth2.googleapis.com/token",
        client_id=cid,
        client_secret=csec,
        scopes=["https://www.googleapis.com/auth/drive.readonly"],
    )


def _build_drive():
    from googleapiclient.discovery import build
    from google.auth.transport.requests import Request
    creds = _load_creds()
    if not creds.valid:
        creds.refresh(Request())
        # persist refreshed token
        db = sqlite3.connect(str(DB_SECRETARY))
        db.execute(
            "UPDATE tenants SET google_access_token = ?, google_token_expiry = ?, updated_at = unixepoch() WHERE google_email = ?",
            (creds.token, int(creds.expiry.timestamp() * 1000) if creds.expiry else None, OWNER_EMAIL),
        )
        db.commit()
        db.close()
    return build("drive", "v3", credentials=creds, cache_discovery=False)


FIELDS = "nextPageToken,files(id,name,mimeType,modifiedTime,size,parents,driveId,webViewLink,trashed)"


def list_drives(drive):
    drives = []
    page = None
    while True:
        r = drive.drives().list(pageSize=100, pageToken=page, fields="nextPageToken,drives(id,name)").execute()
        drives.extend(r.get("drives", []))
        page = r.get("nextPageToken")
        if not page: break
    return drives


def walk_drive_files(drive, drive_id=None, max_pages=10000):
    """Yield file dicts. If drive_id is None, walks My Drive."""
    page = None
    pages = 0
    while pages < max_pages:
        params = {
            "fields": FIELDS,
            "pageSize": 1000,
            "supportsAllDrives": True,
            "includeItemsFromAllDrives": True,
            "pageToken": page,
            "q": "trashed = false",
        }
        if drive_id:
            params["corpora"] = "drive"
            params["driveId"] = drive_id
        else:
            params["corpora"] = "user"
        r = drive.files().list(**params).execute()
        for f in r.get("files", []):
            if not f.get("trashed"):
                yield f
        page = r.get("nextPageToken")
        pages += 1
        if not page: break


def upsert_file(db, f, owner):
    fid = f["id"]
    existing = db.execute("SELECT file_key FROM vault_files WHERE file_key = ?", (fid,)).fetchone()
    if existing:
        db.execute(
            "UPDATE vault_files SET name = ?, mime_type = ?, modified = ?, size = ?, "
            "  download_url = ?, updated_at = ? WHERE file_key = ?",
            (f.get("name"), f.get("mimeType"), f.get("modifiedTime"), f.get("size"),
             f.get("webViewLink"), time.strftime("%Y-%m-%dT%H:%M:%S"), fid),
        )
        return "updated"
    else:
        db.execute(
            "INSERT INTO vault_files(file_key, owner_uid, source, source_id, name, mime_type, "
            "  modified, size, download_url, indexed_state, indexed_at, updated_at) "
            "VALUES(?, ?, 'drive', ?, ?, ?, ?, ?, ?, 'queued', ?, ?)",
            (fid, owner, fid, f.get("name"), f.get("mimeType"),
             f.get("modifiedTime"), f.get("size"), f.get("webViewLink"),
             time.strftime("%Y-%m-%dT%H:%M:%S"), time.strftime("%Y-%m-%dT%H:%M:%S")),
        )
        return "inserted"


def rescan(scope="all"):
    drive = _build_drive()
    db = sqlite3.connect(str(DB_FILEMAP), timeout=30.0)
    n_inserted = n_updated = n_seen = 0
    t0 = time.time()

    if scope in ("all", "mydrive"):
        _log("info", "walking My Drive")
        for i, f in enumerate(walk_drive_files(drive, drive_id=None)):
            r = upsert_file(db, f, OWNER_EMAIL)
            if r == "inserted": n_inserted += 1
            else: n_updated += 1
            n_seen += 1
            if n_seen % 500 == 0:
                db.commit()
                _log("info", f"progress: seen={n_seen} inserted={n_inserted} updated={n_updated} dt={int(time.time()-t0)}s")

    if scope in ("all", "shared"):
        drives = list_drives(drive)
        _log("info", f"found {len(drives)} shared drives")
        for d in drives:
            _log("info", f"walking shared drive: {d['name']} ({d['id']})")
            for i, f in enumerate(walk_drive_files(drive, drive_id=d["id"])):
                r = upsert_file(db, f, OWNER_EMAIL)
                if r == "inserted": n_inserted += 1
                else: n_updated += 1
                n_seen += 1
                if n_seen % 500 == 0:
                    db.commit()
                    _log("info", f"progress: seen={n_seen} inserted={n_inserted} updated={n_updated} dt={int(time.time()-t0)}s")

    db.commit()
    db.close()
    dt = int(time.time() - t0)
    _log("info", f"DONE: seen={n_seen} inserted={n_inserted} updated={n_updated} dt={dt}s")
    return {"seen": n_seen, "inserted": n_inserted, "updated": n_updated, "dt_sec": dt}


def cmd_stats():
    db = sqlite3.connect(str(DB_FILEMAP))
    total = db.execute("SELECT COUNT(*) FROM vault_files").fetchone()[0]
    queued = db.execute("SELECT COUNT(*) FROM vault_files WHERE indexed_state = 'queued'").fetchone()[0]
    ok = db.execute("SELECT COUNT(*) FROM vault_files WHERE indexed_state = 'ok'").fetchone()[0]
    db.close()
    print(f"vault_files total: {total}")
    print(f"  queued: {queued}")
    print(f"  ok:     {ok}")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--stats", action="store_true")
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--shared", action="store_true")
    ap.add_argument("--mydrive", action="store_true")
    a = ap.parse_args()
    if a.stats:
        cmd_stats()
    elif a.all:
        print(json.dumps(rescan("all"), ensure_ascii=False, indent=2))
    elif a.shared:
        print(json.dumps(rescan("shared"), ensure_ascii=False, indent=2))
    elif a.mydrive:
        print(json.dumps(rescan("mydrive"), ensure_ascii=False, indent=2))
    else:
        ap.print_help()
