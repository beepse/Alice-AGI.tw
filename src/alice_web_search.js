'use strict';
// alice_web_search.js — DDG search with AD filtering + URL cleanup
const https = require('https');
const { URLSearchParams } = require('url');

function fetchHtml(url, depth = 0) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml',
        'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8',
      },
      timeout: 8000,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && depth < 3) {
        return fetchHtml(res.headers.location, depth + 1).then(resolve, reject);
      }
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

function decodeEntities(s) {
  return String(s)
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#x27;/g, "'").replace(/&nbsp;/g, ' ');
}

// Strip DDG's redirect wrapper to get the real URL
function unwrapDdgUrl(href) {
  if (!href) return null;
  if (href.startsWith('//duckduckgo.com/l/')) href = 'https:' + href;
  if (href.includes('duckduckgo.com/l/')) {
    const m = href.match(/[?&]uddg=([^&]+)/);
    if (m) return decodeURIComponent(m[1]);
  }
  return href;
}

// Detect if a URL is a DDG/Bing AD wrapper
function isAdUrl(href) {
  if (!href) return false;
  return (
    href.includes('duckduckgo.com/y.js?ad_domain=') ||
    href.includes('ad_provider=bingv') ||
    href.includes('/aclick?') ||
    /[?&]ad_(type|provider|domain)=/i.test(href)
  );
}

// Strip noisy tracking params from final URL  
function cleanFinalUrl(href) {
  try {
    const u = new URL(href);
    const stripPrefixes = ['utm_', 'fbclid', 'gclid', 'mc_', 'ref_'];
    const stripExact = ['ref', 'srsltid', 'spm', 'tag'];
    for (const k of [...u.searchParams.keys()]) {
      if (stripPrefixes.some(p => k.startsWith(p)) || stripExact.includes(k)) {
        u.searchParams.delete(k);
      }
    }
    return u.toString();
  } catch (_) { return href; }
}

async function search(query, opts = {}) {
  const params = new URLSearchParams({ q: query });
  if (opts.region) params.set('kl', opts.region);
  const url = `https://html.duckduckgo.com/html/?${params.toString()}`;
  const html = await fetchHtml(url);
  const seen = new Set();
  const results = [];
  const re = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html)) && results.length < 10) {
    if (isAdUrl(m[1])) continue;
    const rawUrl = unwrapDdgUrl(m[1]);
    if (!rawUrl || isAdUrl(rawUrl)) continue;
    const finalUrl = cleanFinalUrl(rawUrl);
    const host = (() => { try { return new URL(finalUrl).hostname.replace(/^www\./, ''); } catch (_) { return ''; } })();
    if (!host || seen.has(host)) continue; // dedupe by host
    seen.add(host);
    const title = decodeEntities(m[2].replace(/<[^>]+>/g, '').trim());
    const snippet = decodeEntities(m[3].replace(/<[^>]+>/g, '').trim());
    if (title && finalUrl) results.push({ title, url: finalUrl, snippet, host });
  }
  return results;
}

function formatForLine(query, results) {
  if (!results.length) return `「${query}」搜尋沒有結果，或被擋掉的廣告太多。換個關鍵字？`;
  const lines = [`「${query}」前 ${Math.min(5, results.length)} 筆：`];
  results.slice(0, 5).forEach((r, i) => {
    lines.push('');
    lines.push(`${i + 1}. [${r.host}] ${r.title.slice(0, 80)}`);
    if (r.snippet) lines.push(`   ${r.snippet.slice(0, 90)}`);
    lines.push(`   ${r.url.length > 120 ? r.url.slice(0, 120) + '...' : r.url}`);
  });
  return lines.join('\n').slice(0, 4500);
}

module.exports = { search, formatForLine };
