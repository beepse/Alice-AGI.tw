# Alice AGI

Toolbox for building an LLM-as-router AI assistant. Doctrine: the LLM picks
which deterministic tool to run, but does not answer directly. Most user
requests should hit a sub-millisecond SQL lookup, a cached result, or a
lightweight HTTP call. Only fall back to the LLM when nothing else applies.

Built and battle-tested on a real LINE bot serving 116k+ files and a small
team of users.

## What's inside

### Core routing
- `alice_intent.js` — unified intent classifier (rule + LLM fallback)
- `alice_combo_pack.js` — self-learning router that turns each LLM call into
  a deterministic fast-path for the next time

### Async job framework
- `alice_async_jobs.js` — SQLite-backed pending/done job state
- `alice_async_runner.js` — child process dispatcher
- `alice_pipeline_reconciler.py` — 5-min health + heartbeat reconciler

### Search & retrieval
- `alice_web_search.js` — DuckDuckGo HTML scrape, ad filter + dedupe
- `alice_firecrawl.js` — URL → clean text (no API key)
- `alice_browser.js` — headless Chromium `--dump-dom`
- `alice_browser_pro.js` — Playwright multi-step actions (click/fill/screenshot)

### Per-group data isolation
- `alice_group_isolation.{js,py}` — strict per-LINE-group file vault with
  fail-closed access guard and full audit log

### LINE-style paginator
- `alice_paginator.js` — turn one search into multiple LINE replies via
  user-driven "next batch" polling (zero LINE push quota cost)

### Background workers
- `alice_filename_structurer.py` — LLM batch parses 100k+ filenames into
  structured DB columns (date, doc_type, project, county, lot_no, etc.)
- `alice_drive_poller.py` / `alice_drive_rescan.py` — Google Drive change
  detection + full-corpus rescan
- `alice_exam_pipeline.py` — photo OCR via Qwen 2.5-VL, math via SymPy,
  text via Qwen 7B, with answer cache

### Observability
- `alice-watchdog.sh` — service health monitor with grace period,
  cooldown, hourly cap, cross-group audit tail, queue backlog detection
- `alice-worker-tod.sh` — time-of-day worker throttle (peak idle / off-peak full speed)
- `alice_soak_1000.js` — 1000-iteration soak test

## Install

```bash
# Node deps
npm install
# Python deps
pip install -r requirements.txt
# Playwright Chromium
npx playwright install chromium
```

## Usage example: web search via DDG, no API key

```js
const ws = require('./src/alice_web_search');
const hits = await ws.search('asus gx10 price', { region: 'tw-zh' });
console.log(ws.formatForLine('asus gx10 price', hits));
```

## Usage example: async pollable job (LINE friendly)

```js
const aj = require('./src/alice_async_jobs');
const { spawn } = require('child_process');

// 1. user sends URL → create job, reply instantly
const job = aj.create({ lineUserId: 'U_x', query: url, tool: 'firecrawl' });
spawn('node', ['./src/alice_async_runner.js', job.jobId], { detached: true });
// reply: "got it, ask me '結果' in 30s"

// 2. user later sends "結果" → reply with result
const latest = aj.findLatestForUser('U_x');
if (latest.status === 'done') replyLine(latest.result_text);
```

## License

MIT
