'use strict';
// alice_paginator.js
// Deterministic file-search paginator. Skips LLM for the "next batch" UX.

const path = require('path');
const os = require('os');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const FILEMAP_DB = path.join(os.homedir(), '.openclaw', 'file-map.sqlite');
const PAGE_SIZE = 5;
const SESSION_TTL_MS = 30 * 60 * 1000;

// "next-batch" intent regex. Covers Chinese, English, casual variants.
const NEXT_PAT = /^[\s「『（(]*(下一批|下一頁|下一個|下一份|下一組|繼續|繼續找|繼續傳|都不是|不對|不是|再給我|再來|再一批|再五個|再10個|再10筆|再來5個|還有嗎|還有沒|還沒|還有|next|more|continue|另外|其他|別的)[\s\.!?？！，。]*$/i;

let _db;
function db() {
  if (!_db) {
    _db = new Database(FILEMAP_DB);
    _db.pragma('journal_mode = WAL'); _db.pragma('busy_timeout = 10000');
  }
  return _db;
}

function isNextIntent(text) {
  if (!text || typeof text !== 'string') return false;
  return NEXT_PAT.test(text.trim());
}

/**
 * Record a fresh search result set. Returns sessionId.
 * Caller (file-map engine adapter) packages results as
 * [{file_key, name, score, path, payload, source}].
 */
function startSession({ ownerUid, query, results, sourceLine }) {
  if (!ownerUid) throw new Error('startSession: ownerUid required');
  if (!query) throw new Error('startSession: query required');
  if (!Array.isArray(results)) throw new Error('startSession: results array required');
  const sid = crypto.randomBytes(8).toString('hex');
  const now = new Date().toISOString().replace('T', ' ').replace(/\.\d+Z?$/, '');
  db().prepare(
    'INSERT INTO vault_search_sessions(session_id, owner_uid, query, tokens, source_line, created_at, updated_at) ' +
    'VALUES(?, ?, ?, ?, ?, ?, ?)'
  ).run(sid, ownerUid, query, JSON.stringify({last_page: -1}), sourceLine || null, now, now);

  const ins = db().prepare(
    'INSERT INTO vault_search_results(session_id, rank, page, file_key, source, name, score, path, payload, created_at) ' +
    'VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const insertMany = db().transaction((rows) => {
    rows.forEach((r, i) => {
      ins.run(
        sid, i, Math.floor(i / PAGE_SIZE),
        r.file_key || crypto.randomBytes(4).toString('hex'),
        r.source || 'drive',
        r.name || '(unnamed)',
        r.score || 0,
        r.path || '',
        JSON.stringify(r),
        now
      );
    });
  });
  insertMany(results);
  return { sessionId: sid, totalResults: results.length, totalPages: Math.ceil(results.length / PAGE_SIZE) };
}

/**
 * Fetch the next undelivered page for this owner. Returns null if no recent
 * session, an object with .exhausted=true if all pages delivered, otherwise
 * the results.
 */
function getNextPage(ownerUid) {
  const session = db().prepare(
    'SELECT session_id, query, tokens, created_at FROM vault_search_sessions ' +
    'WHERE owner_uid = ? ORDER BY updated_at DESC LIMIT 1'
  ).get(ownerUid);
  if (!session) return null;
  // Parse created_at (TEXT format "YYYY-MM-DD HH:MM:SS"). Treat as local Asia/Taipei.
  const createdMs = Date.parse(session.created_at.replace(' ', 'T') + 'Z');
  if (Number.isNaN(createdMs)) return null;
  if (Date.now() - createdMs > SESSION_TTL_MS) return null;
  let toks = {};
  try { toks = JSON.parse(session.tokens || '{}'); } catch (_) {}
  const lastPage = typeof toks.last_page === 'number' ? toks.last_page : -1;
  const nextPage = lastPage + 1;
  const startRank = nextPage * PAGE_SIZE;
  const rows = db().prepare(
    'SELECT rank, file_key, source, name, score, path, payload FROM vault_search_results ' +
    'WHERE session_id = ? AND rank >= ? AND rank < ? ORDER BY rank'
  ).all(session.session_id, startRank, startRank + PAGE_SIZE);
  if (rows.length === 0) {
    return { sessionId: session.session_id, query: session.query, page: nextPage, results: [], exhausted: true };
  }
  toks.last_page = nextPage;
  db().prepare('UPDATE vault_search_sessions SET tokens = ?, updated_at = ? WHERE session_id = ?')
    .run(JSON.stringify(toks), new Date().toISOString().replace('T', ' ').replace(/\.\d+Z?$/, ''), session.session_id);
  // Get total count for "X 筆中第 P 批" framing
  const total = db().prepare(
    'SELECT COUNT(*) AS n FROM vault_search_results WHERE session_id = ?'
  ).get(session.session_id).n;
  return {
    sessionId: session.session_id,
    query: session.query,
    page: nextPage,
    pageSize: PAGE_SIZE,
    total,
    results: rows.map(r => ({
      rank: r.rank, name: r.name, source: r.source, path: r.path, score: r.score
    })),
    exhausted: false,
  };
}

/**
 * Format a paginator result as user-facing LINE reply text.
 */
function formatReply(page) {
  if (!page) return null;
  if (page.exhausted) {
    return `「${page.query || '上次搜尋'}」已找完，沒有更多了。\n換個關鍵字再搜?`;
  }
  const lines = [];
  const batchNum = page.page + 1;
  const totalBatches = Math.ceil(page.total / page.pageSize);
  lines.push(`「${page.query}」第 ${batchNum}/${totalBatches} 批 (共 ${page.total} 筆):`);
  page.results.forEach(r => {
    const tag = (r.source === 'line_group_files') ? '[群組檔]' : '[Drive]';
    lines.push(`${r.rank + 1}. ${tag} ${r.name}`);
  });
  if ((page.page + 1) * page.pageSize < page.total) {
    lines.push('');
    lines.push('還要找？回「下一批」');
  } else {
    lines.push('');
    lines.push('這是最後一批了。');
  }
  return lines.join('\n');
}

function recordFeedback({ ownerUid, query, fileKey, source, name, feedback, page }) {
  const now = new Date().toISOString().replace('T', ' ').replace(/\.\d+Z?$/, '');
  db().prepare(
    'INSERT INTO vault_search_feedback(owner_uid, query, file_key, source, name, feedback, page, created_at) ' +
    'VALUES(?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(ownerUid, query, fileKey, source || null, name || null, feedback, page || null, now);
}

module.exports = {
  isNextIntent,
  startSession,
  getNextPage,
  formatReply,
  recordFeedback,
  PAGE_SIZE,
  SESSION_TTL_MS,
  // For test
  _NEXT_PAT: NEXT_PAT,
};
