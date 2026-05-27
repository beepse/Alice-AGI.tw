'use strict';
// alice_async_runner.js — dispatched by monitor for slow tool work.
//
// Usage:
//   node alice_async_runner.js <job_id>
//
// Picks the job from alice_async_jobs, runs the right tool based on
// job.tool, writes result back.

const aj = require('./alice_async_jobs.js');
const ws = require('./alice_web_search.js');
const fc = require('./alice_firecrawl.js');

async function runJob(jobId) {
  const job = aj.findByJobId(jobId);
  if (!job) {
    console.error('job not found:', jobId);
    process.exit(1);
  }
  if (job.status !== 'pending') {
    console.error('job not pending:', job.status);
    return;
  }
  aj.start(jobId);
  try {
    let result;
    if (job.tool === 'web_search') {
      const hits = await ws.search(job.query, { region: 'tw-zh' });
      result = ws.formatForLine(job.query, hits);
    } else if (job.tool === 'firecrawl') {
      // job.query may be a URL or "url|note" format
      const url = job.query.split('|')[0].trim();
      const text = await fc.scrape(url);
      result = fc.formatForLine(url, text);
    } else if (job.tool === 'browser') {
      const br = require('./alice_browser.js');
      const url = job.query.split('|')[0].trim();
      const text = await br.renderText(url, { timeBudgetMs: 10000, maxLen: 7500 });
      result = br.formatForLine(url, text);
    } else if (job.tool === 'browser_pro') {
      const br = require('./alice_browser_pro.js');
      const plan = br.parseQuery(job.query);
      const r = await br.runActions(plan);
      result = br.formatForLine(plan, r);
      // attach screenshot id as JSON suffix for LINE image push
      if (r.finalShotId) {
        result += '\n[ALICE_SCREENSHOT_ID:' + r.finalShotId + ']';
      }
    } else {
      throw new Error('unknown tool: ' + job.tool);
    }
    aj.complete(jobId, result);
    console.log('job done:', jobId);
  } catch (e) {
    aj.fail(jobId, e.message || String(e));
    console.error('job failed:', jobId, e.message);
    process.exit(2);
  }
}

const jobId = process.argv[2];
if (!jobId || jobId === '--help') {
  console.log('usage: alice_async_runner.js <job_id>');
  process.exit(0);
}
runJob(jobId);
