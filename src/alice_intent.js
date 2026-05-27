'use strict';
// alice_intent.js — unified intent classifier.
//
// Returns { intent, query, confidence, source, originalText }
//
// intents:
//   chat            — just talk, route to ollama
//   web_search      — find info online (DDG)
//   firecrawl       — read a specific URL's full text
//   browser_render  — render JS-heavy page text
//   browser_shot    — screenshot a page
//   poll_result     — user asking for previous job's result
//   paginator_next  — user asking for next batch of search results
//   calendar        — schedule / list / modify
//   email           — read / send / search emails
//   drive           — find / open / send files
//   exam_photo      — (set by image media handler, not here)
//   weather         — weather query
//   maps            — directions / places
//   memo            — todo / reminder / note
//   chitchat        — explicit chitchat (你好 / 早安 / 謝謝)

const path = require('path');
const os = require('os');
const Database = require('better-sqlite3');

const CACHE_DB = path.join(os.homedir(), '.openclaw', 'secretary.db');
let _db;
function db() {
  if (!_db) {
    _db = new Database(CACHE_DB);
    _db.pragma('journal_mode = WAL');
    _db.pragma('busy_timeout = 10000');
    _db.exec(`
      CREATE TABLE IF NOT EXISTS alice_intent_cache (
        text_hash TEXT PRIMARY KEY,
        text TEXT,
        intent TEXT NOT NULL,
        query TEXT,
        confidence REAL,
        source TEXT,
        hit_count INTEGER DEFAULT 1,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        last_hit_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
    `);
  }
  return _db;
}

const crypto = require('crypto');
function textHash(t) {
  return crypto.createHash('sha256').update(String(t || '').trim().toLowerCase()).digest('hex').slice(0, 24);
}

function cleanQueryByEnglishFirst(raw) {
  let s = String(raw || '').replace(/^[，,。.!！?？\s]+/, '');
  s = s.replace(/^(巡|尋|詢|找|查|的|了|請|幫|我要|直接)+/, '');
  const eng = (s.match(/[A-Za-z][A-Za-z0-9\-_]{0,}/g) || []).filter(t => t.length >= 2);
  const digits = (s.match(/\b\d{2,4}\b/g) || []);
  if (eng.length >= 1 && eng.join('').length >= 4) {
    return [...eng, ...digits].join(' ').trim();
  }
  const FILLER_WORDS = ['我要直接','我要','我想','給我','請給我','幫我搜','幫我找','幫我查','幫我','請給','上網','網路','搜尋','搜巡','搜詢','查詢','查一下','google','search','以及','還有','怎麼買','在哪買','去哪買','哪裡買','哪邊買','哪買','多少錢','最便宜','便宜','購買','報價','售價','價錢','價格','連結','網址','官網','資料','資訊','提供','直接','那我用','幹嘛','請問','想問','一下','需要'];
  let scrubbed = s;
  for (const f of FILLER_WORDS) scrubbed = scrubbed.split(f).join(' ');
  scrubbed = scrubbed.replace(/[的了我你他她它請幫]/g, ' ').replace(/[，,。.!！?？\s]+/g, ' ').trim();
  // filler-only guard
  const FILLER_ONLY = new Set(['連結','網址','官網','提供','給我','請','幫我','搜尋','搜','查','的','了','要','我','你','他','她','它','給','幫']);
  if (scrubbed && scrubbed.split(/\s+/).every(w => FILLER_ONLY.has(w))) return '';
  return scrubbed;
}

// ============ Layer 1: rule-based ============
function ruleClassify(text) {
  const t = String(text || '').trim();
  if (!t) return null;

  // poll_result — very common
  if (/^[\s]*(結果|查到了?嗎|查完了?嗎|找到了?嗎|查的怎麼樣|查得怎麼樣|查完了|完成了嗎|好了嗎|怎麼沒有後續|怎麼還沒|有結果嗎|還沒查到嗎|how about|status|done\?|查詢結果)[\s?？!！。.]*$/i.test(t)) {
    return { intent: 'poll_result', query: '', confidence: 0.98 };
  }

  // paginator_next
  if (/^[\s「『（(]*(下一批|下一頁|下一個|下一份|下一組|繼續|繼續找|繼續傳|都不是|不對|不是|再給我|再來|再一批|再五個|再10個|再來5個|還有嗎|還有沒|還沒|還有|next|more|continue|另外|其他|別的)[\s.!?？！，。]*$/i.test(t)) {
    return { intent: 'paginator_next', query: '', confidence: 0.97 };
  }

  // bare URL or "讀/抓 URL" → firecrawl
  const urlInText = (t.match(/(https?:\/\/[^\s]+)/) || [])[1];
  if (urlInText) {
    if (/^[\s]*(抓|讀|讀內容|讀全文|抓內容|抓全文|看內容|看一下這篇|firecrawl|scrape|讀網頁)/i.test(t)) {
      return { intent: 'firecrawl', query: urlInText, confidence: 0.95 };
    }
    if (/^[\s]*(用browser|用瀏覽器|browser渲染|渲染|render|js抓不到|js抓|去看頁|去開頁|打開頁面)/i.test(t)) {
      return { intent: 'browser_render', query: urlInText, confidence: 0.95 };
    }
    if (/^[\s]*(截圖|screenshot|幫我截|去拍|拍個|抓畫面)/i.test(t)) {
      return { intent: 'browser_shot', query: urlInText, confidence: 0.95 };
    }
    // bare URL or URL with light decoration → firecrawl
    if (t.length < urlInText.length + 30) {
      return { intent: 'firecrawl', query: urlInText, confidence: 0.9 };
    }
  }

  // calendar / reminder
  if (/(行事曆|今天|明天|後天|本週|下週|下午|早上|早會|會議|開會|提醒我|提醒|遠端會|跟.*開會)/.test(t)) {
    // very loose match — calendar handler will further validate
    return { intent: 'calendar', query: t, confidence: 0.7 };
  }

  // email
  if (/(寄信|發信|寄.*給|email|郵件|gmail|草稿|回信|讀.*信|信件)/.test(t)) {
    return { intent: 'email', query: t, confidence: 0.7 };
  }

  // drive / file
  if (/(找.*檔|找檔|drive|雲端|公司資料|這個檔|那個檔|.*\.(pdf|docx?|xlsx?|pptx?)|合約)/.test(t)) {
    return { intent: 'drive', query: t, confidence: 0.7 };
  }

  // explicit search trigger
  const searchTrigger = /^[\s]*(?:上網搜尋|網路搜尋|搜尋一下|搜尋|搜巡|搜詢|google一下|google|查一下|查詢|幫我查|幫我搜|幫我找|search:?)[\s:：]*(.+)/i.exec(t);
  if (searchTrigger) {
    const cleaned = cleanQueryByEnglishFirst(searchTrigger[1]);
    if (cleaned && cleaned.length >= 2) return { intent: 'web_search', query: cleaned, confidence: 0.95 };
  }

  // implicit search: "X 的價格 / X 連結 / X 在哪買 / X 多少錢"
  const implicit = /^(.{2,80}?)(?:的)?(?:價格|價錢|售價|報價|多少錢|在哪買|哪裡買|去哪買|哪邊買|怎麼買|連結|網址|官網)[\s。?？!！]*$/i.exec(t);
  if (implicit) {
    const cleaned = cleanQueryByEnglishFirst(t);
    if (cleaned && cleaned.length >= 2) return { intent: 'web_search', query: cleaned, confidence: 0.85 };
  }

  // anywhere — "X 連結/網址/價格/多少錢/哪買"
  const anywhere = /([A-Za-z0-9一-鿿]{2,40})\s*(?:的)?\s*(連結|網址|官網|價格|售價|報價|多少錢|哪買|哪裡買|去哪買)/i.exec(t);
  if (anywhere) {
    const cleaned = cleanQueryByEnglishFirst(t);
    if (cleaned && cleaned.length >= 2) return { intent: 'web_search', query: cleaned, confidence: 0.75 };
  }

  // chitchat: short + only greeting words
  if (t.length <= 10 && /^(你好|嗨|hi|hello|早安|午安|晚安|謝謝|thanks|嗯|喔|哈囉)$/i.test(t)) {
    return { intent: 'chitchat', query: '', confidence: 0.95 };
  }

  // weather hint  
  if (/(天氣|溫度|下雨|颱風|空氣品質|PM2|aqi)/.test(t)) {
    return { intent: 'weather', query: t, confidence: 0.8 };
  }

  return null;
}

// ============ Layer 3: small LLM fallback ============
async function llmClassify(text, opts = {}) {
  const { default: fetch } = await import('node:http').then(m => ({ default: null })).catch(() => ({ default: null }));
  const http = require('http');
  const body = JSON.stringify({
    model: 'qwen2.5:7b',
    messages: [
      { role: 'system', content: '你是 intent 分類器. 嚴格輸出 JSON: {"intent":"...","query":"..."}. intent 必須是以下其中一個: web_search (查外部資訊/產品/新聞/股價/食物推薦)、firecrawl (給 URL 讀全文)、browser_render (JS-heavy 站渲染)、browser_shot (截圖)、calendar (行程)、email (信件)、drive (公司檔案)、weather (天氣/AQI)、chitchat (打招呼/閒聊/抱怨/情緒/問哲學)、chat (其他真實需要對話的). query 只保留有意義名詞 (品牌+型號/地點/人/事物), 不要包含「連結/網址/官網/提供/請/幫我」這種功能詞. 如果完全沒有有意義關鍵字, query 留空字串.' },
      { role: 'user', content: text },
    ],
    temperature: 0,
    max_tokens: 80,
    stream: false,
    format: 'json',
  });
  return new Promise((resolve) => {
    const req = http.request({ hostname: '127.0.0.1', port: 11434, path: '/api/chat', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 8000 }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          const r = JSON.parse(data);
          const content = r?.message?.content || '';
          const m = content.match(/\{[\s\S]*?\}/);
          if (m) {
            const parsed = JSON.parse(m[0]);
            const validIntents = new Set(['web_search','firecrawl','browser_render','browser_shot','calendar','email','drive','chat','chitchat','weather']);
            if (validIntents.has(parsed.intent)) {
              let q = String(parsed.query || '').trim();
              // post-LLM filler guard
              const FILLER_ONLY = new Set(['連結','網址','官網','提供','給我','請','幫我','搜尋','搜','查','的','了','要','我','你']);
              if (q && q.split(/\s+/).every(w => FILLER_ONLY.has(w))) q = '';
              // if web_search but query is empty, downgrade to chat
              if (parsed.intent === 'web_search' && !q) {
                resolve({ intent: 'chat', query: text, confidence: 0.4, source: 'llm_downgrade' });
                return;
              }
              resolve({ intent: parsed.intent, query: q || text, confidence: 0.6, source: 'llm' });
              return;
            }
          }
        } catch (_) {}
        resolve(null);
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.write(body); req.end();
  });
}

// ============ public API ============
async function classify(text, opts = {}) {
  if (!text || typeof text !== 'string') return { intent: 'chat', query: '', confidence: 0, source: 'empty' };
  const trimmed = text.trim();

  // cache check
  const h = textHash(trimmed);
  try {
    const cached = db().prepare('SELECT intent, query, confidence FROM alice_intent_cache WHERE text_hash = ?').get(h);
    if (cached && cached.confidence >= 0.7) {
      db().prepare('UPDATE alice_intent_cache SET hit_count = hit_count + 1, last_hit_at = unixepoch() WHERE text_hash = ?').run(h);
      return { intent: cached.intent, query: cached.query || '', confidence: cached.confidence, source: 'cache' };
    }
  } catch (_) {}

  // L1 rule
  const ruled = ruleClassify(trimmed);
  if (ruled && ruled.confidence >= 0.85) {
    persistIntent(h, trimmed, ruled.intent, ruled.query, ruled.confidence, 'rule');
    return { ...ruled, source: 'rule' };
  }

  // L2 LLM (if not opted out)
  if (!opts.noLLM) {
    const llm = await llmClassify(trimmed, opts);
    if (llm) {
      // prefer the rule if it agreed, blend confidence
      if (ruled && ruled.intent === llm.intent) {
        const merged = { intent: ruled.intent, query: ruled.query || llm.query, confidence: 0.9, source: 'rule+llm' };
        persistIntent(h, trimmed, merged.intent, merged.query, merged.confidence, merged.source);
        return merged;
      }
      persistIntent(h, trimmed, llm.intent, llm.query, llm.confidence, 'llm');
      return llm;
    }
  }

  // fallback: low-confidence rule or chat
  if (ruled) return { ...ruled, source: 'rule_low' };
  return { intent: 'chat', query: trimmed, confidence: 0.3, source: 'default' };
}

function persistIntent(hash, text, intent, query, conf, source) {
  try {
    db().prepare(
      'INSERT OR REPLACE INTO alice_intent_cache(text_hash, text, intent, query, confidence, source) VALUES(?, ?, ?, ?, ?, ?)'
    ).run(hash, String(text).slice(0, 500), intent, String(query || '').slice(0, 200), conf, source);
  } catch (_) {}
}

function stats() {
  try {
    const total = db().prepare('SELECT COUNT(*) as n FROM alice_intent_cache').get().n;
    const byIntent = db().prepare('SELECT intent, COUNT(*) as n, SUM(hit_count) as hits FROM alice_intent_cache GROUP BY intent ORDER BY hits DESC').all();
    return { total, byIntent };
  } catch (_) { return { total: 0, byIntent: [] }; }
}

module.exports = { classify, ruleClassify, cleanQueryByEnglishFirst, stats };
