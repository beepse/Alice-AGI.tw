'use strict';
// alice_browser.js — headless chromium driver.
// Renders JS-heavy pages that firecrawl-lite can't, takes screenshots.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const CHROMIUM = '/snap/bin/chromium';
const SCREENSHOT_DIR = path.join(os.homedir(), '.openclaw', 'browser', 'alice-shots');
fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

function runChromium(args, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(CHROMIUM, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let stderr = '';
    proc.stdout.on('data', c => chunks.push(c));
    proc.stderr.on('data', c => stderr += c.toString());
    const timer = setTimeout(() => { proc.kill('SIGKILL'); reject(new Error('chromium timeout')); }, timeoutMs);
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 && code !== null) return reject(new Error('chromium exit ' + code + ': ' + stderr.slice(0, 300)));
      resolve(Buffer.concat(chunks));
    });
    proc.on('error', reject);
  });
}

function htmlToText(html) {
  let s = String(html);
  s = s.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '');
  s = s.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '');
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(/<\/?(p|div|br|li|h\d|tr|article|section)[^>]*>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  s = s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
       .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
  return s.split('\n').map(l => l.trim()).filter(Boolean).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function renderText(url, opts = {}) {
  const timeBudget = opts.timeBudgetMs || 8000;
  const buf = await runChromium([
    '--headless', '--disable-gpu', '--no-sandbox',
    '--hide-scrollbars', '--mute-audio',
    `--virtual-time-budget=${timeBudget}`,
    '--dump-dom',
    url,
  ], 30000);
  const html = buf.toString('utf-8');
  let text = htmlToText(html);
  const maxLen = opts.maxLen || 8000;
  if (text.length > maxLen) text = text.slice(0, maxLen) + '\n\n...(以下省略)...';
  return text;
}

async function screenshot(url, opts = {}) {
  const id = crypto.randomBytes(6).toString('hex');
  const out = path.join(SCREENSHOT_DIR, `${id}.png`);
  await runChromium([
    '--headless', '--disable-gpu', '--no-sandbox',
    '--hide-scrollbars',
    `--virtual-time-budget=${opts.timeBudgetMs || 8000}`,
    `--screenshot=${out}`,
    `--window-size=${opts.width || 1280},${opts.height || 1600}`,
    url,
  ], 35000);
  if (!fs.existsSync(out)) throw new Error('screenshot file not created');
  const size = fs.statSync(out).size;
  return { path: out, fileId: id, sizeBytes: size };
}

function formatForLine(url, text) {
  const header = `🌐 ${url} (real browser render)\n${'─'.repeat(20)}\n`;
  return (header + text).slice(0, 4500);
}

module.exports = { renderText, screenshot, formatForLine };
