// Immediate dispatch: fire a Claude cloud session for one issue.
// Invoked by the dispatch workflow when an issue gets the `claude-task` label.
// Usage: node scripts/fire-task.mjs <issue-number>

import {
  gh,
  OWNER,
  REPO,
  fireRoutine,
  taskPrompt,
  lastFire,
  recordFire,
  setLabels,
  getQuotaResetsAt,
  setQuotaResetsAt,
  prFor,
} from './lib.mjs';

const DEDUPE_MINUTES = 10;

const issueNumber = Number(process.argv[2]);
if (!Number.isInteger(issueNumber)) {
  throw new Error(`usage: fire-task.mjs <issue-number> (got: ${process.argv[2]})`);
}

const issue = await gh(`/repos/${OWNER}/${REPO}/issues/${issueNumber}`);
const labels = issue.labels.map((l) => l.name);

if (issue.state !== 'open' || !labels.includes('claude-task')) {
  console.log(`#${issueNumber}: not an open claude-task issue; nothing to do`);
  process.exit(0);
}
if (labels.includes('claude:in-review') || (await prFor(issueNumber))) {
  console.log(`#${issueNumber}: already has a PR; nothing to do`);
  process.exit(0);
}

// Guard against double-fire (the workflow triggers on both `opened` and `labeled`).
const fired = await lastFire(issueNumber);
if (fired && Date.now() - fired.at.getTime() < DEDUPE_MINUTES * 60 * 1000) {
  console.log(`#${issueNumber}: fired ${fired.at.toISOString()}, within dedupe window; skipping`);
  process.exit(0);
}

const resetsAt = await getQuotaResetsAt();
if (resetsAt && resetsAt > new Date()) {
  console.log(`#${issueNumber}: quota exhausted until ${resetsAt.toISOString()}; queued for sweeper`);
  await setLabels(issueNumber, { add: ['claude:queued'] });
  process.exit(0);
}

const result = await fireRoutine(taskPrompt(issue));

if (!result.ok && result.quotaExhausted) {
  await setQuotaResetsAt(result.resetsAt);
  await setLabels(issueNumber, { add: ['claude:queued'] });
  const when = result.resetsAt ? result.resetsAt.toISOString() : 'unknown (will retry periodically)';
  await gh(`/repos/${OWNER}/${REPO}/issues/${issueNumber}/comments`, {
    method: 'POST',
    body: {
      body: `Usage quota is exhausted (resets: ${when}). This task is queued — the sweeper will launch it automatically after the reset.`,
    },
  });
  console.log(`#${issueNumber}: quota exhausted, queued (resets ${when})`);
  process.exit(0);
}

await recordFire(issueNumber, result.data);
console.log(`#${issueNumber}: session fired`);
