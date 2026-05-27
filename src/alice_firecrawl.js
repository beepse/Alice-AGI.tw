'use strict';
// alice_firecrawl.js — lightweight URL → markdown extractor.
// Uses simple fetch + html→text strip. Not as smart as actual firecrawl SaaS,
// but no API key, no rate limit, fully local.

const https = require('https');
const http = require('http');
const { URL } = require('url');

function fetchHtml(targetUrl, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(targetUrl); } catch (_) { return reject(new Error('bad URL')); }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8',
      },
      timeout: 15000,
    }, (res) => {
      // follow up to 3 redirects
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        const next = new URL(res.headers.location, u).toString();
        return fetchHtml(next, maxBytes).then(resolve, reject);
      }
      let total = 0;
      const chunks = [];
      res.on('data', (c) => {
        total += c.length;
        if (total > maxBytes) { req.destroy(); reject(new Error('too large')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

function htmlToText(html) {
  let s = String(html);
  // strip script + style
  s = s.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '');
  s = s.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '');
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  // preserve some structure
  s = s.replace(/<\/?(p|div|br|li|h\d|tr)[^>]*>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  s = s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
       .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
  // collapse whitespace
  s = s.split('\n').map(l => l.trim()).filter(Boolean).join('\n');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

async function scrape(url, opts = {}) {
  const maxLen = opts.maxLen || 8000;
  const html = await fetchHtml(url);
  let text = htmlToText(html);
  if (text.length > maxLen) text = text.slice(0, maxLen) + '\n\n...(以下省略)...';
  return text;
}

function formatForLine(url, text) {
  const header = `📄 ${url}\n${'─'.repeat(20)}\n`;
  return (header + text).slice(0, 4500);
}

module.exports = { scrape, formatForLine };
