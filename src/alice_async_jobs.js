'use strict';
// alice_async_jobs.js — async job state for the "user-polled" pattern.
//
// Flow:
//   1. LINE message arrives, classified as slow-tool work
//   2. create() makes a job, returns immediately. monitor sends reply
//      "我在查, 1 分鐘後問我「結果」".
//   3. Background worker (spawned by monitor) calls the tool, then complete()
//      with result text.
//   4. User later sends "結果" / "查到了嗎" → monitor calls findLatestPending or
//      findLatestForUser → returns result if done.

const path = require('path');
const os = require('os');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const DB = path.join(os.homedir(), '.openclaw', 'secretary.db');
let _db;
function db() {
  if (!_db) {
    _db = new Database(DB);
    _db.pragma('journal_mode = WAL');
    _db.pragma('busy_timeout = 10000');
  }
  return _db;
}

function create({ lineUserId, lineSource, query, tool }) {
  if (!lineUserId || !query || !tool) throw new Error('create: lineUserId+query+tool required');
  const jobId = crypto.randomBytes(8).toString('hex');
  db().prepare(
    'INSERT INTO alice_async_jobs(job_id, line_user_id, line_source, query, tool, status) ' +
    'VALUES(?, ?, ?, ?, ?, ?)'
  ).run(jobId, lineUserId, lineSource || null, query, tool, 'pending');
  return { jobId, status: 'pending' };
}

function start(jobId) {
  db().prepare(
    "UPDATE alice_async_jobs SET status='running', started_at=unixepoch() WHERE job_id=?"
  ).run(jobId);
}

function complete(jobId, resultText) {
  db().prepare(
    "UPDATE alice_async_jobs SET status='done', result_text=?, finished_at=unixepoch() WHERE job_id=?"
  ).run(String(resultText || '').slice(0, 50000), jobId);
}

function fail(jobId, errorText) {
  db().prepare(
    "UPDATE alice_async_jobs SET status='error', error_text=?, finished_at=unixepoch() WHERE job_id=?"
  ).run(String(errorText || '').slice(0, 5000), jobId);
}

function findByJobId(jobId) {
  return db().prepare('SELECT * FROM alice_async_jobs WHERE job_id=?').get(jobId);
}

function findLatestPending(lineUserId) {
  // any non-finished job (pending or running)
  return db().prepare(
    "SELECT * FROM alice_async_jobs WHERE line_user_id=? AND status IN ('pending','running') " +
    "ORDER BY created_at DESC LIMIT 1"
  ).get(lineUserId);
}

function findLatestForUser(lineUserId, maxAgeSec = 1800) {
  // any job (done/error/pending/running) in last N seconds
  return db().prepare(
    "SELECT * FROM alice_async_jobs WHERE line_user_id=? AND created_at >= unixepoch() - ? " +
    "ORDER BY created_at DESC LIMIT 1"
  ).get(lineUserId, maxAgeSec);
}

function bumpPoll(jobId) {
  db().prepare('UPDATE alice_async_jobs SET poll_count = poll_count + 1 WHERE job_id=?').run(jobId);
}

function cleanupOld(maxAgeSec = 86400) {
  const r = db().prepare(
    'DELETE FROM alice_async_jobs WHERE created_at < unixepoch() - ? AND status IN (\'done\',\'error\')'
  ).run(maxAgeSec);
  return r.changes;
}

module.exports = {
  create, start, complete, fail,
  findByJobId, findLatestPending, findLatestForUser,
  bumpPoll, cleanupOld,
};
