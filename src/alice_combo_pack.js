'use strict';
// alice_combo_pack.js
// Self-bootstrapping router: tokenize user message → lookup combo_packs →
// if hit, return target tool/action/params (deterministic, ms).
//
// LLM fallback path is the LEARNER: when LLM picks tool X with params P for
// query Q, we tokenize Q and record (kw_set, X, P) in combo_packs so the next
// matching query bypasses LLM.

const path = require('path');
const os = require('os');
const Database = require('better-sqlite3');

const DB_PATH = path.join(os.homedir(), '.openclaw', 'secretary.db');
let _db;
function db() {
  if (!_db) {
    _db = new Database(DB_PATH);
    _db.pragma('journal_mode = WAL'); _db.pragma('busy_timeout = 10000');
  }
  return _db;
}

// Crude but effective Chinese+English tokenizer.
// 1. Extract ASCII words (length >= 2).
// 2. Extract CJK n-grams (bigram + trigram) since Chinese has no spaces.
// 3. Filter stopwords and pure-digit tokens.
const STOP = new Set([
  '的','了','是','在','我','你','他','她','我們','你們','他們','和','跟','或','但','且',
  '一個','一下','可以','需要','請','幫我','幫忙','麻煩','謝謝','請問','嗎','吧','喔','耶',
  'a','an','the','is','are','was','were','to','of','and','or','but','for','with','please',
  'hi','hey','hello','thanks',
]);

function tokenize(text) {
  if (!text || typeof text !== 'string') return [];
  const out = new Set();
  // ASCII words
  const asciiWords = text.match(/[A-Za-z][A-Za-z0-9_]+/g) || [];
  for (const w of asciiWords) {
    const lw = w.toLowerCase();
    if (lw.length >= 2 && !STOP.has(lw)) out.add(lw);
  }
  // CJK n-grams. Strip non-CJK first.
  const cjkOnly = text.replace(/[^㐀-鿿]/g, ' ');
  const chunks = cjkOnly.split(/\s+/).filter(Boolean);
  for (const chunk of chunks) {
    if (chunk.length === 1) {
      if (!STOP.has(chunk)) out.add(chunk);
      continue;
    }
    // bigrams
    for (let i = 0; i < chunk.length - 1; i++) {
      const bg = chunk.slice(i, i + 2);
      if (!STOP.has(bg)) out.add(bg);
    }
    // trigrams
    for (let i = 0; i < chunk.length - 2; i++) {
      const tg = chunk.slice(i, i + 3);
      if (!STOP.has(tg)) out.add(tg);
    }
  }
  return Array.from(out).sort();
}

function keywordSetKey(tokens) {
  // canonicalize: sorted JSON array of (up to top 8) tokens
  return JSON.stringify(tokens.slice(0, 8));
}

/**
 * Try to find a combo pack matching this query.
 * scopes are tried in priority order: per-user > per-group > global.
 * Match policy: any pack whose keyword_set is a SUBSET of the query's tokens.
 * Returns the highest-hit-count, highest-confidence match or null.
 */
function lookup({ text, userId, groupId }) {
  const tokens = tokenize(text);
  if (tokens.length === 0) return null;
  const tokenSet = new Set(tokens);
  const scopes = [];
  if (userId) scopes.push('user:' + userId);
  if (groupId) scopes.push('group:' + groupId);
  scopes.push('global');
  for (const scope of scopes) {
    const candidates = db().prepare(
      'SELECT id, keyword_set, target_tool, target_action, target_params_json, hit_count, confidence ' +
      'FROM combo_packs WHERE scope = ? ORDER BY hit_count DESC, confidence DESC'
    ).all(scope);
    for (const c of candidates) {
      let kws;
      try { kws = JSON.parse(c.keyword_set); } catch (_) { continue; }
      if (!Array.isArray(kws) || kws.length === 0) continue;
      const isSubset = kws.every(k => tokenSet.has(k));
      if (isSubset) {
        // bump hit count
        db().prepare('UPDATE combo_packs SET hit_count = hit_count + 1, last_hit_at = ? WHERE id = ?')
          .run(Math.floor(Date.now()/1000), c.id);
        return {
          packId: c.id,
          scope,
          target_tool: c.target_tool,
          target_action: c.target_action,
          target_params: c.target_params_json ? JSON.parse(c.target_params_json) : {},
          confidence: c.confidence,
          hit_count: c.hit_count + 1,
          matched_keywords: kws,
        };
      }
    }
  }
  return null;
}

/**
 * Learn from an LLM-driven tool call. After the LLM picks tool X with params P
 * for query Q, this function adds the keyword set to combo_packs so future
 * matching queries bypass LLM.
 */
function learn({ text, userId, groupId, targetTool, targetAction, targetParams, scope, source }) {
  const tokens = tokenize(text);
  if (tokens.length === 0) return null;
  // Keep the top 3-5 tokens as the discriminator (more permissive matching)
  const kwSet = tokens.slice(0, 4);
  if (kwSet.length === 0) return null;
  const setKey = JSON.stringify(kwSet);
  const finalScope = scope
    || (userId ? 'user:' + userId : (groupId ? 'group:' + groupId : 'global'));
  // Dedupe: if same (scope, keyword_set, target) exists, just bump hit_count
  const existing = db().prepare(
    'SELECT id FROM combo_packs WHERE scope = ? AND keyword_set = ? AND target_tool = ? AND COALESCE(target_action,\'\') = COALESCE(?,\'\')'
  ).get(finalScope, setKey, targetTool, targetAction || '');
  if (existing) {
    db().prepare('UPDATE combo_packs SET hit_count = hit_count + 1, last_hit_at = ? WHERE id = ?')
      .run(Math.floor(Date.now()/1000), existing.id);
    return { existing: true, packId: existing.id };
  }
  const r = db().prepare(
    'INSERT INTO combo_packs(scope, keyword_set, target_tool, target_action, target_params_json, source, confidence, hit_count, last_hit_at) ' +
    'VALUES(?, ?, ?, ?, ?, ?, ?, 1, ?)'
  ).run(
    finalScope, setKey, targetTool, targetAction || null,
    targetParams ? JSON.stringify(targetParams) : null,
    source || 'llm_inferred', 0.7, Math.floor(Date.now()/1000)
  );
  return { existing: false, packId: r.lastInsertRowid };
}

function stats() {
  const total = db().prepare('SELECT COUNT(*) as n FROM combo_packs').get().n;
  const byScope = db().prepare("SELECT scope, COUNT(*) AS n, SUM(hit_count) AS hits FROM combo_packs GROUP BY scope").all();
  return { total, byScope };
}

module.exports = { tokenize, lookup, learn, stats };
