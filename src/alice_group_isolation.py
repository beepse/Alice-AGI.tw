"""alice_group_isolation — per-LINE-group file vault with hard isolation.

Doctrine: every file that comes in via LINE is scoped to exactly one group_id
(or "dm:<user_id>" for DM). All retrieval requires the caller to declare the
requesting group_id; mismatches are logged to audit + refused.

Public API
----------
  GroupVault()                            : open (creates folders if missing)
  vault.record_file(group_id, user_id,
                    src_path, original_name,
                    message_id, mime_type) -> str (new local_path)
  vault.list_group_files(group_id, limit) -> [dict]
  vault.assert_access(file_id, requesting_group_id, user_id, action) -> dict
                                            (returns file row or raises)
  vault.upsert_group(group_id, group_name)
  vault.upsert_member(group_id, user_id, display_name)
  vault.mark_member_left(group_id, user_id)
  vault.audit(limit)                      : recent cross-group attempts

Folder layout
-------------
  ~/.openclaw/groups/<group_dir>/
      metadata.json
      members.json     (mirror of DB roster)
      files/<file_id>__<sanitized_name>
      chat-log.ndjson  (later)
"""

from __future__ import annotations
import hashlib, json, os, re, shutil, sqlite3, time, uuid
from pathlib import Path
from typing import Optional

DB_PATH = Path.home() / ".openclaw" / "secretary.db"
GROUPS_ROOT = Path.home() / ".openclaw" / "groups"


class CrossGroupAccessError(Exception):
    """Raised when caller tries to access a file belonging to a different group."""


def _group_dir(group_id: str) -> str:
    # SHA-1 first 16 hex; avoids special chars in path, deterministic.
    return hashlib.sha1(group_id.encode("utf-8")).hexdigest()[:16]


def _sanitize_name(name: str) -> str:
    name = re.sub(r"[^\w一-鿿　-ヿ.\-]+", "_", name or "file")
    return name[:120] or "file"


class GroupVault:
    def __init__(self, db_path: Path = DB_PATH, groups_root: Path = GROUPS_ROOT):
        self.db_path = db_path
        self.groups_root = groups_root
        self.groups_root.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(str(db_path), isolation_level=None, timeout=10.0)
        self._db.execute("PRAGMA journal_mode = WAL")

    # ----- group + member management -----
    def upsert_group(self, group_id: str, group_name: Optional[str] = None) -> None:
        gdir = self.groups_root / _group_dir(group_id)
        (gdir / "files").mkdir(parents=True, exist_ok=True)
        meta_path = gdir / "metadata.json"
        meta = {}
        if meta_path.exists():
            try:
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
            except Exception:
                meta = {}
        meta["group_id"] = group_id
        if group_name:
            meta["group_name"] = group_name
        meta["last_seen_at"] = int(time.time())
        meta.setdefault("created_at", int(time.time()))
        meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
        now = int(time.time())
        self._db.execute(
            "INSERT INTO line_groups(group_id, group_name, created_at, last_seen_at) "
            "VALUES(?, ?, ?, ?) "
            "ON CONFLICT(group_id) DO UPDATE SET "
            "  group_name = COALESCE(excluded.group_name, line_groups.group_name), "
            "  last_seen_at = excluded.last_seen_at",
            (group_id, group_name, now, now),
        )

    def upsert_member(self, group_id: str, user_id: str, display_name: Optional[str] = None) -> None:
        self.upsert_group(group_id)
        now = int(time.time())
        self._db.execute(
            "INSERT INTO line_group_members(group_id, user_id, display_name, joined_at) "
            "VALUES(?, ?, ?, ?) "
            "ON CONFLICT(group_id, user_id) DO UPDATE SET "
            "  display_name = COALESCE(excluded.display_name, line_group_members.display_name), "
            "  left_at = NULL",
            (group_id, user_id, display_name, now),
        )
        self._mirror_members_to_file(group_id)

    def mark_member_left(self, group_id: str, user_id: str) -> None:
        self._db.execute(
            "UPDATE line_group_members SET left_at = ? WHERE group_id = ? AND user_id = ?",
            (int(time.time()), group_id, user_id),
        )
        self._mirror_members_to_file(group_id)

    def _mirror_members_to_file(self, group_id: str) -> None:
        rows = self._db.execute(
            "SELECT user_id, display_name, joined_at, left_at FROM line_group_members "
            "WHERE group_id = ? ORDER BY joined_at",
            (group_id,),
        ).fetchall()
        roster = [
            {"user_id": r[0], "display_name": r[1], "joined_at": r[2], "left_at": r[3]}
            for r in rows
        ]
        gdir = self.groups_root / _group_dir(group_id)
        gdir.mkdir(parents=True, exist_ok=True)
        (gdir / "members.json").write_text(
            json.dumps(roster, ensure_ascii=False, indent=2), encoding="utf-8"
        )

    # ----- file recording -----
    def record_file(
        self,
        group_id: str,
        uploader_user_id: Optional[str],
        src_path: str,
        original_name: str,
        message_id: Optional[str] = None,
        mime_type: Optional[str] = None,
    ) -> str:
        """Move src_path into the group's vault folder. Returns new local_path.

        If src_path is in /tmp/openclaw/, the file is MOVED (not copied) so the
        global tmp dump shrinks. If src_path is elsewhere (e.g. already in the
        group folder), it's just registered.
        """
        self.upsert_group(group_id)
        file_id = uuid.uuid4().hex[:16]
        gdir = self.groups_root / _group_dir(group_id) / "files"
        gdir.mkdir(parents=True, exist_ok=True)
        safe_name = _sanitize_name(original_name)
        dst = gdir / f"{file_id}__{safe_name}"
        src = Path(src_path)
        if src.resolve() != dst.resolve():
            if str(src).startswith("/tmp/"):
                shutil.move(str(src), str(dst))
            else:
                shutil.copy2(str(src), str(dst))
        size = dst.stat().st_size if dst.exists() else 0
        sha = hashlib.sha1()
        with open(dst, "rb") as f:
            for chunk in iter(lambda: f.read(65536), b""):
                sha.update(chunk)
        self._db.execute(
            "INSERT INTO line_group_files(file_id, group_id, uploader_user_id, "
            "  original_name, local_path, mime_type, size, message_id, hash) "
            "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (file_id, group_id, uploader_user_id, original_name, str(dst),
             mime_type, size, message_id, sha.hexdigest()),
        )
        return str(dst)

    def list_group_files(self, group_id: str, limit: int = 50) -> list[dict]:
        cur = self._db.execute(
            "SELECT file_id, original_name, local_path, mime_type, size, "
            "  uploaded_at, uploader_user_id, message_id "
            "FROM line_group_files WHERE group_id = ? "
            "ORDER BY uploaded_at DESC LIMIT ?",
            (group_id, limit),
        )
        cols = [c[0] for c in cur.description]
        return [dict(zip(cols, r)) for r in cur.fetchall()]

    # ----- HARD ACCESS GUARD -----
    def assert_access(
        self,
        file_id: str,
        requesting_group_id: str,
        requesting_user_id: Optional[str] = None,
        action: str = "read",
    ) -> dict:
        """Return file row IF requester's group matches file's group, else raise.

        EVERY caller that wants to read/send a recorded file MUST go through
        this function. The audit log records both ALLOW and DENY decisions.
        """
        cur = self._db.execute(
            "SELECT file_id, group_id, original_name, local_path, mime_type, size "
            "FROM line_group_files WHERE file_id = ?",
            (file_id,),
        )
        row = cur.fetchone()
        if not row:
            self._audit(requesting_group_id, requesting_user_id, file_id, None,
                        action, "DENY_NOT_FOUND", "")
            raise CrossGroupAccessError(f"file_id {file_id} not in vault")
        file_group = row[1]
        allowed = (file_group == requesting_group_id)
        self._audit(
            requesting_group_id, requesting_user_id, file_id, file_group,
            action, "ALLOW" if allowed else "DENY_CROSS_GROUP",
            "" if allowed else f"requested by {requesting_group_id} but file belongs to {file_group}",
        )
        if not allowed:
            raise CrossGroupAccessError(
                f"Cross-group access denied: file belongs to {file_group}, "
                f"requested by {requesting_group_id}"
            )
        cols = ["file_id", "group_id", "original_name", "local_path", "mime_type", "size"]
        return dict(zip(cols, row))

    def _audit(self, req_gid, req_uid, file_id, file_gid, action, decision, ctx) -> None:
        self._db.execute(
            "INSERT INTO line_cross_group_audit"
            "(requesting_group_id, requesting_user_id, file_id, file_group_id, action, decision, context) "
            "VALUES(?, ?, ?, ?, ?, ?, ?)",
            (req_gid, req_uid, file_id, file_gid, action, decision, ctx),
        )

    def recent_audit(self, limit: int = 50) -> list[dict]:
        cur = self._db.execute(
            "SELECT ts, requesting_group_id, requesting_user_id, file_id, file_group_id, "
            "action, decision, context FROM line_cross_group_audit "
            "ORDER BY ts DESC LIMIT ?",
            (limit,),
        )
        cols = [c[0] for c in cur.description]
        return [dict(zip(cols, r)) for r in cur.fetchall()]


# CLI smoke test (only runs when invoked directly)
if __name__ == "__main__":
    import sys
    v = GroupVault()
    print("db_path:", v.db_path)
    print("groups_root:", v.groups_root)
    if len(sys.argv) > 1 and sys.argv[1] == "selftest":
        # Round trip
        v.upsert_group("C_test_group_A", "Test Group A")
        v.upsert_member("C_test_group_A", "U_test_member_1", "Test User 1")
        # Create a dummy file
        tmp = Path("/tmp/_alice_isolation_selftest.txt")
        tmp.write_text("selftest payload")
        local = v.record_file("C_test_group_A", "U_test_member_1",
                              str(tmp), "selftest_doc.txt",
                              message_id="msg_xxx", mime_type="text/plain")
        print("recorded:", local)
        files = v.list_group_files("C_test_group_A")
        print("group A has", len(files), "file(s)")
        # Allowed access
        ok = v.assert_access(files[0]["file_id"], "C_test_group_A", "U_test_member_1", "read")
        print("ALLOW path:", ok["local_path"])
        # Cross-group denial
        try:
            v.assert_access(files[0]["file_id"], "C_test_group_B", "U_attacker", "read")
        except CrossGroupAccessError as e:
            print("DENY path: blocked as expected:", e)
        print("audit tail:")
        for a in v.recent_audit(5):
            print(" ", a)
