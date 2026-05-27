'use strict';
// 1000× soak: exercise every live production path. Mix random operations.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const iso = require('./alice_group_isolation.js');
const pag = require('./alice_paginator.js');
const combo = require('./alice_combo_pack.js');

const N = 1000;
const SEED = 42;

// Simple seeded RNG so test is reproducible
let _seed = SEED;
function rand() {
  _seed = (_seed * 1664525 + 1013904223) >>> 0;
  return _seed / 0xffffffff;
}
function pick(arr) { return arr[Math.floor(rand() * arr.length)]; }
function randint(n) { return Math.floor(rand() * n); }

// --- prep test corpus ---
const NUM_GROUPS = 10;
const FILES_PER_GROUP = 5;
const groups = Array.from({length: NUM_GROUPS}, (_, i) => `C_soak_grp_${String.fromCharCode(65 + i)}`);
const groupFiles = {};
console.log('# prep: seeding', NUM_GROUPS, 'groups ×', FILES_PER_GROUP, 'files each');
for (const g of groups) {
  iso.upsertGroup(g, 'Soak Test Group ' + g);
  iso.upsertMember(g, 'U_soak_user_' + g.slice(-1));
  groupFiles[g] = [];
  for (let i = 0; i < FILES_PER_GROUP; i++) {
    const tmp = '/tmp/_soak_seed_' + g + '_' + i + '.txt';
    fs.writeFileSync(tmp, `payload ${g} #${i}`);
    const r = iso.recordFile({
      groupId: g, uploaderUserId: 'U_soak_user_' + g.slice(-1),
      srcPath: tmp, originalName: `${g}_doc_${i}.txt`, messageId: `msg_${g}_${i}`,
      mimeType: 'text/plain'
    });
    groupFiles[g].push(r.fileId);
  }
}

// --- test categories ---
const intentSamples = [
  // truthy
  ['下一批', true], ['下一頁', true], ['不是', true], ['next', true],
  ['more', true], ['繼續', true], ['再給我', true], ['還有嗎', true],
  ['還沒', true], ['continue', true], ['其他', true], ['另外', true],
  ['再來', true], ['再五個', true],
  // falsy
  ['這個就對了', false], ['hello', false], ['謝謝', false],
  ['幫我看一下', false], ['抱歉', false], ['好的', false],
  ['不錯', false], ['for sure', false], ['沒事', false],
  ['有點疑問', false], ['你好', false], ['ok', false],
];

const sampleQueries = [
  '找太陽光電的評選須知', '幫我找苑中契約', '大湖國小檢驗項目',
  '台電查核函', '勞保局公文', '評選須知 100年', '太陽光電 排佈圖',
];

// --- run ---
const results = { pass: 0, fail: 0, byCat: {}, latency: { all: [], byCat: {} } };
const t0 = Date.now();

for (let i = 0; i < N; i++) {
  const cat = pick([
    'cross_group_deny', 'cross_group_deny', 'cross_group_deny',
    'same_group_allow', 'same_group_allow', 'same_group_allow',
    'intent_check', 'intent_check',
    'paginator_session',
    'combo_round_trip',
    'send_external_path',
  ]);

  const opStart = process.hrtime.bigint();
  let ok = false;
  let detail = '';
  try {
    if (cat === 'cross_group_deny') {
      const ga = pick(groups);
      let gb;
      do { gb = pick(groups); } while (gb === ga);
      const fid = pick(groupFiles[ga]);
      // Expected: DENY
      try {
        iso.assertAccess({fileId: fid, requestingGroupId: gb, requestingUserId: 'U_attacker'});
        detail = 'BUG: cross-group allowed';
        ok = false;
      } catch (e) {
        if (e.name === 'CrossGroupAccessError') ok = true;
        else detail = 'unexpected error: ' + e.message;
      }
    } else if (cat === 'same_group_allow') {
      const g = pick(groups);
      const fid = pick(groupFiles[g]);
      const row = iso.assertAccess({fileId: fid, requestingGroupId: g, requestingUserId: 'U_soak_user_' + g.slice(-1)});
      ok = (row.file_id === fid);
      if (!ok) detail = 'returned row file_id mismatch';
    } else if (cat === 'intent_check') {
      const [text, expected] = pick(intentSamples);
      const got = pag.isNextIntent(text);
      ok = (got === expected);
      if (!ok) detail = `text="${text}" got=${got} expected=${expected}`;
    } else if (cat === 'paginator_session') {
      const uid = 'U_soak_pag_' + randint(1000);
      const results8 = Array.from({length: 8}, (_, j) => ({
        file_key: 'sk_'+j, name: 'doc_'+j+'.pdf', source: 'drive', path: '/x', score: 1-j*0.1
      }));
      const sess = pag.startSession({ownerUid: uid, query: 'test', results: results8, sourceLine: 'dm:' + uid});
      const p1 = pag.getNextPage(uid);
      const p2 = pag.getNextPage(uid);
      const p3 = pag.getNextPage(uid);
      ok = !!sess && !!p1 && !!p2 && !!p3 && p3.exhausted === true;
      if (!ok) detail = `session=${!!sess} p1=${!!p1} p2=${!!p2} p3.exhausted=${p3&&p3.exhausted}`;
    } else if (cat === 'combo_round_trip') {
      const q = pick(sampleQueries);
      const uid = 'U_soak_combo_' + randint(50);
      combo.learn({text: q, userId: uid, targetTool: 'office_assistant', targetAction: 'file_search', targetParams: {query: q}});
      const hit = combo.lookup({text: q, userId: uid});
      ok = !!hit && hit.target_tool === 'office_assistant';
      if (!ok) detail = 'lookup missed after learn';
    } else if (cat === 'send_external_path') {
      // Path outside vault should always ALLOW
      const verdict = iso.enforceFileSendAccess({
        filePath: '/tmp/x.pdf',
        requestingGroupId: pick(groups),
        requestingUserId: 'U_outside'
      });
      ok = (verdict.allowed === true && verdict.reason === 'outside_vault');
      if (!ok) detail = JSON.stringify(verdict);
    }
  } catch (e) {
    detail = 'THROW: ' + e.message;
    ok = false;
  }
  const dtNs = Number(process.hrtime.bigint() - opStart);
  const dtMs = dtNs / 1e6;

  results.byCat[cat] = results.byCat[cat] || { pass: 0, fail: 0 };
  results.latency.byCat[cat] = results.latency.byCat[cat] || [];
  results.latency.byCat[cat].push(dtMs);
  results.latency.all.push(dtMs);
  if (ok) {
    results.pass++;
    results.byCat[cat].pass++;
  } else {
    results.fail++;
    results.byCat[cat].fail++;
    if (results.fail <= 10) console.log(`FAIL #${i+1} cat=${cat} ${detail}`);
  }
}

const totalMs = Date.now() - t0;
function pct(arr, p) {
  const s = arr.slice().sort((a,b)=>a-b);
  return s[Math.floor(s.length * p)] || 0;
}

console.log('\n=== SOAK 1000× RESULTS ===');
console.log(`total: ${results.pass}/${N} pass  (${results.fail} fail)  wall=${totalMs}ms  throughput=${(N/totalMs*1000).toFixed(0)} ops/s`);
console.log('\nper-category:');
for (const [cat, r] of Object.entries(results.byCat)) {
  const lats = results.latency.byCat[cat];
  console.log(`  ${cat.padEnd(22)} ${r.pass}/${r.pass+r.fail}  p50=${pct(lats,0.5).toFixed(2)}ms  p95=${pct(lats,0.95).toFixed(2)}ms  max=${Math.max(...lats).toFixed(2)}ms`);
}
console.log(`\noverall latency: p50=${pct(results.latency.all, 0.5).toFixed(2)}ms  p95=${pct(results.latency.all, 0.95).toFixed(2)}ms  p99=${pct(results.latency.all, 0.99).toFixed(2)}ms  max=${Math.max(...results.latency.all).toFixed(2)}ms`);
console.log(`\nFINAL: ${results.fail === 0 ? '✓ ALL 1000 PASS' : '✗ ' + results.fail + ' FAILURES'}`);
process.exit(results.fail === 0 ? 0 : 1);
