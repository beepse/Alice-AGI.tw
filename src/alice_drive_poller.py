"""alice_drive_poller — poll Google Drive changes API every 60s for
<owner-email>, log new/modified files, and queue them for the
existing file-map engine to ingest.

Uses Drive changes API (https://developers.google.com/drive/api/reference/rest/v3/changes)
which is efficient: returns only what changed since last page token.

For each new file:
  1. Insert into vault_files (file_key=Drive fileId) with indexed_state='queued'
  2. The existing gx10_full_summary_worker.py will pick it up
"""

from __future__ import annotations
import argparse, json, os, sqlite3, sys, time
from pathlib import Path

HOME = Path.home()
DB_SECRETARY = HOME / ".openclaw" / "secretary.db"
DB_FILEMAP = HOME / ".openclaw" / "file-map.sqlite"
STATE_FILE = HOME / ".openclaw" / "drive-poller.state.json"
HEARTBEAT_PATH = HOME / ".openclaw" / "heartbeats" / "drive-poller.beat"
LOG = HOME / ".openclaw" / "logs" / "alice-drive-poller.log"
OWNER_EMAIL = "<owner-email>"
POLL_INTERVAL = 60

# OAuth: read client + refresh tokens from secretary + setup-wizard
SETUP_WIZARD = HOME / "openclaw-extensions" / "secretary" / "scripts" / "setup-wizard.sh"


def _log(level, msg, **kw):
    LOG.parent.mkdir(parents=True, exist_ok=True)
    rec = {"ts": time.strftime("%Y-%m-%dT%H:%M:%S"), "level": level, "msg": msg}
    rec.update(kw)
    with LOG.open("a", encoding="utf-8") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    print(json.dumps(rec, ensure_ascii=False), flush=True)


def _load_client_creds():
    """Read GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET. They live in env or in
    setup-wizard.sh defaults."""
    cid = os.environ.get("GOOGLE_CLIENT_ID")
    csec = os.environ.get("GOOGLE_CLIENT_SECRET")
    if cid and csec:
        return cid, csec
    if SETUP_WIZARD.exists():
        text = SETUP_WIZARD.read_text(encoding="utf-8", errors="replace")
        import re
        m1 = re.search(r'DEFAULT_GOOGLE_CLIENT_ID="(?:\$\{[^:}]+:-)?([^"}]+)"', text)
        m2 = re.search(r'DEFAULT_GOOGLE_CLIENT_SECRET="(?:\$\{[^:}]+:-)?([^"}]+)"', text)
        if m1 and m2 and 'PLACEHOLDER' not in m1.group(1):
            return m1.group(1), m2.group(1)
    raise RuntimeError("no GOOGLE_CLIENT_ID/SECRET in env or setup-wizard.sh")


def _load_tenant_tokens():
    db = sqlite3.connect(str(DB_SECRETARY))
    row = db.execute(
        "SELECT line_user_id, google_access_token, google_refresh_token, google_token_expiry "
        "FROM tenants WHERE google_email = ?",
        (OWNER_EMAIL,),
    ).fetchone()
    db.close()
    if not row:
        raise RuntimeError(f"no tenant row for {OWNER_EMAIL}")
    return {
        "line_user_id": row[0],
        "access_token": row[1],
        "refresh_token": row[2],
        "expiry": row[3],
    }


def _persist_tokens(access, refresh, expiry_ms):
    db = sqlite3.connect(str(DB_SECRETARY))
    db.execute(
        "UPDATE tenants SET google_access_token = ?, "
        "  google_refresh_token = COALESCE(?, google_refresh_token), "
        "  google_token_expiry = ?, updated_at = unixepoch() "
        "WHERE google_email = ?",
        (access, refresh, expiry_ms, OWNER_EMAIL),
    )
    db.commit()
    db.close()


def _state_load():
    if STATE_FILE.exists():
        try:
            return json.loads(STATE_FILE.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {}


def _state_save(d):
    STATE_FILE.write_text(json.dumps(d, ensure_ascii=False, indent=2), encoding="utf-8")


class DrivePoller:
    def __init__(self):
        from google.oauth2.credentials import Credentials
        from googleapiclient.discovery import build
        self.client_id, self.client_secret = _load_client_creds()
        tk = _load_tenant_tokens()
        self.creds = Credentials(
            token=tk["access_token"],
            refresh_token=tk["refresh_token"],
            token_uri="https://oauth2.googleapis.com/token",
            client_id=self.client_id,
            client_secret=self.client_secret,
            scopes=["https://www.googleapis.com/auth/drive.readonly"],
        )
        self.drive = build("drive", "v3", credentials=self.creds, cache_discovery=False)

    def _refresh_if_needed(self):
        from google.auth.transport.requests import Request
        if not self.creds.valid:
            self.creds.refresh(Request())
            _persist_tokens(
                self.creds.token,
                self.creds.refresh_token,
                int(self.creds.expiry.timestamp() * 1000) if self.creds.expiry else None,
            )

    def get_or_init_page_token(self):
        state = _state_load()
        if state.get("page_token"):
            return state["page_token"]
        self._refresh_if_needed()
        r = self.drive.changes().getStartPageToken(supportsAllDrives=True).execute()
        tok = r.get("startPageToken")
        state["page_token"] = tok
        state["initialized_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
        _state_save(state)
        _log("info", "initialized startPageToken", token=tok)
        return tok

    def poll_once(self):
        self._refresh_if_needed()
        state = _state_load()
        page_token = state.get("page_token") or self.get_or_init_page_token()
        seen_changes = 0
        ingested = 0
        while page_token:
            resp = self.drive.changes().list(
                pageToken=page_token,
                supportsAllDrives=True,
                includeItemsFromAllDrives=True,
                includeRemoved=True,
                fields="nextPageToken,newStartPageToken,changes(fileId,changeType,removed,time,file(id,name,mimeType,modifiedTime,size,parents,driveId,webViewLink))",
                pageSize=100,
            ).execute()
            changes = resp.get("changes", [])
            seen_changes += len(changes)
            for ch in changes:
                self._handle_change(ch)
                if not ch.get("removed") and ch.get("file"):
                    ingested += 1
            if resp.get("nextPageToken"):
                page_token = resp["nextPageToken"]
                state["page_token"] = page_token
                _state_save(state)
            elif resp.get("newStartPageToken"):
                state["page_token"] = resp["newStartPageToken"]
                _state_save(state)
                break
            else:
                break
        if seen_changes:
            _log("info", f"poll: {seen_changes} change(s), {ingested} ingested")
        return seen_changes

    def _handle_change(self, ch):
        if ch.get("removed"):
            _log("info", "file removed", fileId=ch.get("fileId"))
            return
        f = ch.get("file") or {}
        fid = f.get("id")
        name = f.get("name")
        if not fid or not name:
            return
        # Queue the file in vault_files. The full_summary_worker will pick it up.
        db = sqlite3.connect(str(DB_FILEMAP), timeout=10.0)
        try:
            existing = db.execute(
                "SELECT indexed_at FROM vault_files WHERE file_key = ?",
                (fid,),
            ).fetchone()
            if existing:
                # Just bump updated_at
                db.execute(
                    "UPDATE vault_files SET name = ?, mime_type = ?, modified = ?, "
                    "  updated_at = ? WHERE file_key = ?",
                    (name, f.get("mimeType"), f.get("modifiedTime"),
                     time.strftime("%Y-%m-%dT%H:%M:%S"), fid),
                )
                db.commit()
                _log("info", "file updated", fileId=fid, name=name)
            else:
                db.execute(
                    "INSERT INTO vault_files(file_key, owner_uid, source, source_id, "
                    "  name, mime_type, modified, indexed_state, updated_at) "
                    "VALUES(?, ?, 'drive', ?, ?, ?, ?, 'queued', ?)",
                    (fid, OWNER_EMAIL, fid, name, f.get("mimeType"),
                     f.get("modifiedTime"), time.strftime("%Y-%m-%dT%H:%M:%S")),
                )
                db.commit()
                _log("info", "file enqueued", fileId=fid, name=name)
        finally:
            db.close()

    def loop(self):
        _log("info", "drive poller loop START", interval=POLL_INTERVAL)
        while True:
            try:
                self.poll_once()
                HEARTBEAT_PATH.parent.mkdir(parents=True, exist_ok=True)
                HEARTBEAT_PATH.write_text(str(int(time.time())))
            except Exception as e:
                _log("error", f"poll failed: {e}")
            time.sleep(POLL_INTERVAL)


def cli():
    ap = argparse.ArgumentParser()
    ap.add_argument("--once", action="store_true")
    ap.add_argument("--loop", action="store_true")
    ap.add_argument("--init", action="store_true", help="Initialize startPageToken only")
    args = ap.parse_args()
    p = DrivePoller()
    if args.init:
        tok = p.get_or_init_page_token()
        print("page_token:", tok)
    elif args.once:
        n = p.poll_once()
        print(f"polled, {n} change(s)")
    elif args.loop:
        p.loop()
    else:
        print("usage: --init | --once | --loop")


if __name__ == "__main__":
    cli()
