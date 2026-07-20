// Sweeper: the quota-resume and safety-net loop, run on a cron schedule.
//
// For every open issue labeled `claude-task`, it:
//   - marks issues whose work branch has a PR as `claude:in-review`
//   - skips issues that were fired recently (assumed still in progress)
//   - skips issues a session marked `BLOCKED:` (until a human intervenes)
//   - (re-)fires everything else: never-started tasks, tasks queued during
//     quota exhaustion, and stale tasks whose session died mid-run
//   - on a 429, records the Retry-After reset time so later sweeps skip
//     firing until the quota window has actually reset

import {
  gh,
  OWNER,
  REPO,
  fireRoutine,
  taskPrompt,
  lastFire,
  isBlocked,
  recordFire,
  setLabels,
  getQuotaResetsAt,
  setQuotaResetsAt,
  prFor,
} from './lib.mjs';

const STALE_HOURS = Number(process.env.STALE_HOURS ?? 3);

const now = new Date();
let quotaResetsAt = await getQuotaResetsAt();
let quotaBlocked = Boolean(quotaResetsAt && quotaResetsAt > now);
if (quotaBlocked) {
  console.log(`quota exhausted until ${quotaResetsAt.toISOString()}; will only sync labels this run`);
}

const issues = await gh(
  `/repos/${OWNER}/${REPO}/issues?labels=claude-task&state=open&per_page=100`,
);

for (const issue of issues) {
  if (issue.pull_request) continue; // label search also returns PRs
  const n = issue.number;
  const labels = issue.labels.map((l) => l.name);

  // Completion check: the artifact (a PR from the work branch) is the truth.
  const pr = await prFor(n);
  if (pr) {
    if (!labels.includes('claude:in-review')) {
      await setLabels(n, {
        add: ['claude:in-review'],
        remove: ['claude:in-progress', 'claude:queued'],
      });
      console.log(`#${n}: PR ${pr.html_url} found -> claude:in-review`);
    }
    continue;
  }

  if (labels.includes('claude:blocked')) {
    console.log(`#${n}: blocked, waiting for human`);
    continue;
  }

  const fired = await lastFire(n);

  // A session reported BLOCKED: since the last fire — park the task.
  if (await isBlocked(n, fired?.at ?? null)) {
    await setLabels(n, { add: ['claude:blocked'], remove: ['claude:in-progress'] });
    console.log(`#${n}: session reported BLOCKED -> claude:blocked`);
    continue;
  }

  const ageMs = fired ? now.getTime() - fired.at.getTime() : Infinity;
  if (fired && ageMs < STALE_HOURS * 3600 * 1000) {
    console.log(`#${n}: fired ${fired.at.toISOString()}, assumed in progress`);
    continue;
  }

  if (quotaBlocked) {
    console.log(`#${n}: pending, deferred until quota reset`);
    continue;
  }

  const reason = fired ? `stale (last fire ${fired.at.toISOString()})` : 'never fired';
  const result = await fireRoutine(taskPrompt(issue));

  if (!result.ok && result.quotaExhausted) {
    quotaBlocked = true;
    quotaResetsAt = result.resetsAt;
    await setQuotaResetsAt(result.resetsAt);
    console.log(
      `#${n}: fire got 429; quota resets ${result.resetsAt?.toISOString() ?? 'unknown'} — deferring remaining tasks`,
    );
    await setLabels(n, { add: ['claude:queued'] });
    continue;
  }

  await recordFire(n, result.data);
  console.log(`#${n}: ${reason} -> session fired`);
}

console.log('sweep complete');
