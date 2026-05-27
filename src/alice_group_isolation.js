'use strict';
// alice_group_isolation.js
// Node mirror of bin/alice_group_isolation.py. Same SQLite DB, same folder
// layout, same semantics. Used by core LINE message handler to record files
// AT INGEST TIME so they land in the correct per-group vault, not /tmp.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

// Reuse better-sqlite3 already installed for the secretary plugin
const Database = require('better-sqlite3');

const DB_PATH = path.join(os.homedir(), '.openclaw', 'secretary.db');
const GROUPS_ROOT = path.join(os.homedir(), '.openclaw', 'groups');

let _db;
function db() {
  if (!_db) {
    _db = new Database(DB_PATH);
    _db.pragma('journal_mode = WAL'); _db.pragma('busy_timeout = 10000');
  }
  return _db;
}

function groupDir(groupId) {
  return crypto.createHash('sha1').update(String(groupId)).digest('hex').slice(0, 16);
}

function sanitizeName(name) {
  const s = String(name || 'file').replace(/[^\w一-鿿　-ヿ\.\-]+/g, '_');
  return s.slice(0, 120) || 'file';
}

function upsertGroup(groupId, groupName) {
  if (!groupId) throw new Error('upsertGroup: groupId required');
  const gdir = path.join(GROUPS_ROOT, groupDir(groupId));
  fs.mkdirSync(path.join(gdir, 'files'), { recursive: true });
  const metaPath = path.join(gdir, 'metadata.json');
  let meta = {};
  if (fs.existsSync(metaPath)) {
    try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch (_) {}
  }
  meta.group_id = groupId;
  if (groupName) meta.group_name = groupName;
  const now = Math.floor(Date.now() / 1000);
  meta.last_seen_at = now;
  if (!meta.created_at) meta.created_at = now;
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
  db().prepare(
    'INSERT INTO line_groups(group_id, group_name, created_at, last_seen_at) ' +
    'VALUES(?, ?, ?, ?) ' +
    'ON CONFLICT(group_id) DO UPDATE SET ' +
    '  group_name = COALESCE(excluded.group_name, line_groups.group_name), ' +
    '  last_seen_at = excluded.last_seen_at'
  ).run(groupId, groupName || null, now, now);
}

function upsertMember(groupId, userId, displayName) {
  upsertGroup(groupId);
  const now = Math.floor(Date.now() / 1000);
  db().prepare(
    'INSERT INTO line_group_members(group_id, user_id, display_name, joined_at) ' +
    'VALUES(?, ?, ?, ?) ' +
    'ON CONFLICT(group_id, user_id) DO UPDATE SET ' +
    '  display_name = COALESCE(excluded.display_name, line_group_members.display_name), ' +
    '  left_at = NULL'
  ).run(groupId, userId, displayName || null, now);
  mirrorMembersToFile(groupId);
}

function mirrorMembersToFile(groupId) {
  const rows = db().prepare(
    'SELECT user_id, display_name, joined_at, left_at FROM line_group_members ' +
    'WHERE group_id = ? ORDER BY joined_at'
  ).all(groupId);
  const gdir = path.join(GROUPS_ROOT, groupDir(groupId));
  fs.mkdirSync(gdir, { recursive: true });
  fs.writeFileSync(
    path.join(gdir, 'members.json'),
    JSON.stringify(rows, null, 2),
    'utf8'
  );
}

/**
 * Move (or copy if not in /tmp) `srcPath` into this group's vault folder.
 * Returns { fileId, localPath }.
 *
 * SAFE TO CALL FROM HOT PATH: small fs ops + 1 SQL insert. No network, no LLM.
 * Roughly ~5-15ms for a few-MB file (hash dominates).
 */
function recordFile({ groupId, uploaderUserId, srcPath, originalName, messageId, mimeType }) {
  if (!groupId) throw new Error('recordFile: groupId required (use "dm:<userId>" for DMs)');
  if (!srcPath) throw new Error('recordFile: srcPath required');
  upsertGroup(groupId);
  const fileId = crypto.randomBytes(8).toString('hex');
  const filesDir = path.join(GROUPS_ROOT, groupDir(groupId), 'files');
  fs.mkdirSync(filesDir, { recursive: true });
  const safe = sanitizeName(originalName || path.basename(srcPath));
  const dst = path.join(filesDir, `${fileId}__${safe}`);
  if (path.resolve(srcPath) !== path.resolve(dst)) {
    if (srcPath.startsWith('/tmp/')) {
      try { fs.renameSync(srcPath, dst); }
      catch (_) { fs.copyFileSync(srcPath, dst); try { fs.unlinkSync(srcPath); } catch(__){} }
    } else {
      fs.copyFileSync(srcPath, dst);
    }
  }
  const stat = fs.statSync(dst);
  const hash = crypto.createHash('sha1');
  hash.update(fs.readFileSync(dst));
  const hex = hash.digest('hex');
  db().prepare(
    'INSERT INTO line_group_files(file_id, group_id, uploader_user_id, ' +
    '  original_name, local_path, mime_type, size, message_id, hash) ' +
    'VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(fileId, groupId, uploaderUserId || null, originalName || safe,
        dst, mimeType || null, stat.size, messageId || null, hex);
  return { fileId, localPath: dst };
}

class CrossGroupAccessError extends Error {
  constructor(msg) { super(msg); this.name = 'CrossGroupAccessError'; }
}

/**
 * MANDATORY for any file retrieval. Returns the file row on ALLOW; throws
 * CrossGroupAccessError on DENY. All decisions are logged to
 * line_cross_group_audit.
 */
function assertAccess({ fileId, requestingGroupId, requestingUserId, action }) {
  if (!fileId) throw new Error('assertAccess: fileId required');
  if (!requestingGroupId) throw new Error('assertAccess: requestingGroupId required');
  const act = action || 'read';
  const row = db().prepare(
    'SELECT file_id, group_id, original_name, local_path, mime_type, size ' +
    'FROM line_group_files WHERE file_id = ?'
  ).get(fileId);
  if (!row) {
    audit(requestingGroupId, requestingUserId, fileId, null, act, 'DENY_NOT_FOUND', '');
    throw new CrossGroupAccessError(`file_id ${fileId} not in vault`);
  }
  const allowed = (row.group_id === requestingGroupId);
  audit(
    requestingGroupId, requestingUserId, fileId, row.group_id, act,
    allowed ? 'ALLOW' : 'DENY_CROSS_GROUP',
    allowed ? '' : `requested by ${requestingGroupId} but file belongs to ${row.group_id}`
  );
  if (!allowed) {
    throw new CrossGroupAccessError(
      `Cross-group access denied: file belongs to ${row.group_id}, ` +
      `requested by ${requestingGroupId}`
    );
  }
  return row;
}

function audit(reqGid, reqUid, fileId, fileGid, action, decision, ctx) {
  db().prepare(
    'INSERT INTO line_cross_group_audit' +
    '(requesting_group_id, requesting_user_id, file_id, file_group_id, action, decision, context) ' +
    'VALUES(?, ?, ?, ?, ?, ?, ?)'
  ).run(reqGid || null, reqUid || null, fileId || null, fileGid || null,
        action, decision, ctx || '');
}

function listGroupFiles(groupId, limit = 50) {
  return db().prepare(
    'SELECT file_id, original_name, local_path, mime_type, size, ' +
    '  uploaded_at, uploader_user_id, message_id ' +
    'FROM line_group_files WHERE group_id = ? ' +
    'ORDER BY uploaded_at DESC LIMIT ?'
  ).all(groupId, limit);
}

module.exports = {
  recordFile,
  assertAccess,
  upsertGroup,
  upsertMember,
  listGroupFiles,
  CrossGroupAccessError,
  // For test/debug
  _groupDir: groupDir,
};

/**
 * Enforce cross-group access at file_send time. Returns
 * {allowed: bool, reason: string, fileRow?: object}.
 *
 * - If filePath is NOT inside any group vault (e.g. Drive cache, Desktop):
 *   allowed=true, reason='outside_vault' (audit logged with action=send_external).
 * - If filePath IS inside a group vault:
 *     - requestingGroupId must match the file's owning group, else DENY.
 *     - If no requestingGroupId is given, DENY (fail closed).
 *
 * This is the hard gate ALL file-send paths must go through.
 */
function enforceFileSendAccess({ filePath, requestingGroupId, requestingUserId }) {
  if (!filePath) {
    return { allowed: false, reason: 'no_file_path' };
  }
  const absInVault = filePath.startsWith(GROUPS_ROOT + '/');
  if (!absInVault) {
    audit(requestingGroupId || null, requestingUserId || null, null, null,
          'send_external', 'ALLOW_NON_VAULT', 'path=' + filePath);
    return { allowed: true, reason: 'outside_vault' };
  }
  // Look up by local_path
  const row = db().prepare(
    'SELECT file_id, group_id, original_name, local_path FROM line_group_files WHERE local_path = ?'
  ).get(filePath);
  if (!row) {
    audit(requestingGroupId || null, requestingUserId || null, null, null,
          'send_vault_orphan', 'DENY_VAULT_PATH_NOT_REGISTERED', 'path=' + filePath);
    return { allowed: false, reason: 'vault_path_not_in_registry' };
  }
  if (!requestingGroupId) {
    audit(null, requestingUserId || null, row.file_id, row.group_id,
          'send', 'DENY_NO_SOURCE_GROUP', 'caller did not provide requestingGroupId');
    return { allowed: false, reason: 'no_requesting_group_id' };
  }
  const ok = (row.group_id === requestingGroupId);
  audit(requestingGroupId, requestingUserId || null, row.file_id, row.group_id,
        'send', ok ? 'ALLOW' : 'DENY_CROSS_GROUP',
        ok ? '' : 'send-time cross-group attempt');
  if (!ok) {
    return {
      allowed: false,
      reason: 'cross_group',
      fileGroup: row.group_id,
      requestedBy: requestingGroupId,
    };
  }
  return { allowed: true, reason: 'ok', fileRow: row };
}

module.exports.enforceFileSendAccess = enforceFileSendAccess;

