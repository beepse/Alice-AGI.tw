'use strict';
// alice_browser_pro.js — full-action browser via playwright-core
// Capabilities: navigate, click_text, type_into, screenshot, get_text, scroll, wait
//
// Job format: query = JSON-encoded action sequence
//   { actions: [{type, ...args}, ...], finalScreenshot: bool, finalText: bool }
//
// Single-action shortcut: query = "screenshot:URL" or "render:URL" works too.

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const PW = require('playwright-core');

const SHOTS_DIR = path.join(os.homedir(), '.openclaw', 'browser', 'alice-shots');
fs.mkdirSync(SHOTS_DIR, { recursive: true });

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

async function runActions(plan) {
  const browser = await PW.chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 1600 },
    locale: 'zh-TW',
    userAgent: 'Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();
  const log = [];
  const artifacts = [];

  try {
    for (const action of plan.actions || []) {
      const t = action.type;
      try {
        if (t === 'navigate' || t === 'goto') {
          await page.goto(action.url, { waitUntil: action.waitUntil || 'domcontentloaded', timeout: 25000 });
          log.push(`navigate → ${action.url}`);
        } else if (t === 'click_text') {
          await page.getByText(action.text, { exact: action.exact || false }).first().click({ timeout: 10000 });
          log.push(`click_text "${action.text}"`);
        } else if (t === 'click_selector' || t === 'click') {
          await page.locator(action.selector).first().click({ timeout: 10000 });
          log.push(`click ${action.selector}`);
        } else if (t === 'type' || t === 'fill') {
          await page.locator(action.selector).first().fill(String(action.value || ''));
          log.push(`fill ${action.selector} = ${String(action.value).slice(0, 40)}`);
        } else if (t === 'press') {
          await page.keyboard.press(action.key);
          log.push(`press ${action.key}`);
        } else if (t === 'wait') {
          await page.waitForTimeout(action.ms || 1000);
          log.push(`wait ${action.ms || 1000}ms`);
        } else if (t === 'wait_for') {
          await page.locator(action.selector).first().waitFor({ timeout: action.timeout || 10000 });
          log.push(`wait_for ${action.selector}`);
        } else if (t === 'screenshot') {
          const id = crypto.randomBytes(6).toString('hex');
          const out = path.join(SHOTS_DIR, `${id}.png`);
          await page.screenshot({ path: out, fullPage: !!action.fullPage });
          artifacts.push({ kind: 'screenshot', path: out, fileId: id });
          log.push(`screenshot → ${id}.png`);
        } else if (t === 'scroll') {
          const px = action.pixels || 800;
          await page.evaluate((y) => window.scrollBy(0, y), px);
          log.push(`scroll ${px}px`);
        } else {
          log.push(`unknown action: ${t}`);
        }
      } catch (ae) {
        log.push(`!! ${t} failed: ${ae.message}`);
        if (!plan.continueOnError) throw ae;
      }
    }

    let finalText = null;
    if (plan.finalText) {
      const html = await page.content();
      finalText = htmlToText(html).slice(0, plan.maxTextLen || 7500);
    }
    let finalShotId = null;
    if (plan.finalScreenshot) {
      const id = crypto.randomBytes(6).toString('hex');
      const out = path.join(SHOTS_DIR, `${id}.png`);
      await page.screenshot({ path: out, fullPage: !!plan.fullPage });
      artifacts.push({ kind: 'final_screenshot', path: out, fileId: id });
      finalShotId = id;
    }
    return { ok: true, log, artifacts, finalText, finalShotId, url: page.url() };
  } finally {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

// Helper: parse simple shorthand: "screenshot:URL" / "render:URL" / "json:{...}"
function parseQuery(q) {
  q = String(q || '').trim();
  if (q.startsWith('json:')) return JSON.parse(q.slice(5));
  const m = q.match(/^(screenshot|render):(https?:\/\/\S+)$/);
  if (m) {
    return m[1] === 'screenshot'
      ? { actions: [{ type: 'goto', url: m[2] }, { type: 'wait', ms: 2000 }], finalScreenshot: true, fullPage: true }
      : { actions: [{ type: 'goto', url: m[2] }, { type: 'wait', ms: 1500 }], finalText: true };
  }
  // bare URL → default render
  const url = (q.match(/(https?:\/\/\S+)/) || [])[1];
  if (url) return { actions: [{ type: 'goto', url }, { type: 'wait', ms: 1500 }], finalText: true };
  throw new Error('unparseable browser query: ' + q);
}

function formatForLine(plan, result) {
  const lines = ['🌐 browser action 結果'];
  lines.push('─'.repeat(20));
  lines.push(`頁面: ${result.url || '?'}`);
  lines.push(`步驟: ${result.log.length}`);
  result.log.slice(0, 8).forEach(l => lines.push(`  ${l}`));
  if (result.finalShotId) lines.push(`截圖: alice-shots/${result.finalShotId}.png`);
  if (result.finalText) {
    lines.push('');
    lines.push('內容:');
    lines.push(result.finalText.slice(0, 3500));
  }
  return lines.join('\n').slice(0, 4500);
}

module.exports = { runActions, parseQuery, formatForLine };

// CLI mode
if (require.main === module) {
  const q = process.argv[2];
  if (!q) { console.log('usage: alice_browser_pro.js "<query>"'); process.exit(0); }
  const plan = parseQuery(q);
  runActions(plan).then(r => {
    console.log(formatForLine(plan, r));
  }).catch(e => { console.error('ERR:', e.message); process.exit(1); });
}
