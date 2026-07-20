// Shared helpers for the orchestrator scripts.
// Requires Node 20+ (global fetch). No dependencies.
//
// Env:
//   GITHUB_TOKEN      - provided by GitHub Actions
//   REPO              - "owner/name", provided by the workflows
//   ROUTINE_FIRE_URL  - HTTP fire endpoint of your Claude Code routine
//   ROUTINE_TOKEN     - bearer token for the fire endpoint

const GH_API = 'https://api.github.com';

export const [OWNER, REPO] = (process.env.REPO ?? '/').split('/');

export const MARKER = '<!-- claude-orchestrator';
const QUOTA_VAR = 'QUOTA_RESETS_AT';

export async function gh(path, { method = 'GET', body } = {}) {
  const res = await fetch(`${GH_API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      'x-github-api-version': '2022-11-28',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    throw new Error(`GitHub ${method} ${path} -> ${res.status}: ${await res.text()}`);
  }
  return res.status === 204 ? null : res.json();
}

// ---------------------------------------------------------------------------
// Routine firing
// ---------------------------------------------------------------------------

export function parseRetryAfter(header) {
  if (!header) return null;
  const secs = Number(header);
  if (Number.isFinite(secs)) return new Date(Date.now() + secs * 1000);
  const date = new Date(header);
  return Number.isNaN(date.getTime()) ? null : date;
}

// Returns {ok: true, data} on success,
// {ok: false, quotaExhausted: true, resetsAt: Date|null} on a 429.
// Throws on any other failure.
export async function fireRoutine(text) {
  const res = await fetch(process.env.ROUTINE_FIRE_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${process.env.ROUTINE_TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ text }),
  });
  if (res.status === 429) {
    return {
      ok: false,
      quotaExhausted: true,
      resetsAt: parseRetryAfter(res.headers.get('retry-after')),
    };
  }
  if (!res.ok) {
    throw new Error(`Routine fire failed: ${res.status}: ${await res.text()}`);
  }
  const data = await res.json().catch(() => ({}));
  return { ok: true, data };
}

export function sessionUrl(fireResponse) {
  return fireResponse?.url ?? fireResponse?.session_url ?? fireResponse?.web_url ?? null;
}

// ---------------------------------------------------------------------------
// Quota state, stored as a repo-level Actions variable (best effort — if the
// token can't write variables, we degrade to plain periodic retry, which is
// acceptable: fires during exhaustion just return another cheap 429).
// ---------------------------------------------------------------------------

export async function getQuotaResetsAt() {
  try {
    const v = await gh(`/repos/${OWNER}/${REPO}/actions/variables/${QUOTA_VAR}`);
    const date = new Date(v.value);
    return Number.isNaN(date.getTime()) ? null : date;
  } catch {
    return null;
  }
}

export async function setQuotaResetsAt(date) {
  if (!date) return;
  const value = date.toISOString();
  try {
    await gh(`/repos/${OWNER}/${REPO}/actions/variables/${QUOTA_VAR}`, {
      method: 'PATCH',
      body: { name: QUOTA_VAR, value },
    });
  } catch {
    try {
      await gh(`/repos/${OWNER}/${REPO}/actions/variables`, {
        method: 'POST',
        body: { name: QUOTA_VAR, value },
      });
    } catch (err) {
      console.log(`note: could not record quota reset time (${err.message}); falling back to periodic retry`);
    }
  }
}

// ---------------------------------------------------------------------------
// Issue helpers
// ---------------------------------------------------------------------------

export function branchFor(issueNumber) {
  return `claude/issue-${issueNumber}`;
}

export function taskPrompt(issue) {
  const branch = branchFor(issue.number);
  return `You are an autonomous coding agent handling GitHub issue #${issue.number} in ${OWNER}/${REPO}.

## Task: ${issue.title}

${issue.body ?? '(no description — use the title as the full task)'}

## Working rules
- Do all work on branch \`${branch}\`. If it already exists on the remote, check it out and continue from it — a previous session may have made progress; review its commits before starting.
- Commit in small increments and push after every commit, so progress survives if this session is interrupted.
- When the task is complete, open a pull request from \`${branch}\` to the default branch. The PR body must include the line \`Fixes #${issue.number}\`. Merging is handled automatically once CI passes — do not merge the PR yourself.
- If you cannot proceed (ambiguous requirements, missing access, broken environment), post a comment on issue #${issue.number} starting with \`BLOCKED:\` explaining exactly what you need, then stop.
- Stay strictly within the scope of this issue.`;
}

export async function setLabels(issueNumber, { add = [], remove = [] }) {
  for (const label of add) {
    await gh(`/repos/${OWNER}/${REPO}/issues/${issueNumber}/labels`, {
      method: 'POST',
      body: { labels: [label] },
    });
  }
  for (const label of remove) {
    try {
      await gh(
        `/repos/${OWNER}/${REPO}/issues/${issueNumber}/labels/${encodeURIComponent(label)}`,
        { method: 'DELETE' },
      );
    } catch {
      // label wasn't present — fine
    }
  }
}

async function listComments(issueNumber) {
  // Ascending order; 100 most recent is plenty for fire markers.
  return gh(`/repos/${OWNER}/${REPO}/issues/${issueNumber}/comments?per_page=100`);
}

// Returns {at: Date} of the most recent fire marker, or null if never fired.
export async function lastFire(issueNumber) {
  const comments = await listComments(issueNumber);
  for (let i = comments.length - 1; i >= 0; i--) {
    const match = comments[i].body?.match(/<!-- claude-orchestrator fired_at=(\S+) -->/);
    if (match) {
      const at = new Date(match[1]);
      if (!Number.isNaN(at.getTime())) return { at };
    }
  }
  return null;
}

// True if a comment posted after the last fire starts with "BLOCKED:".
export async function isBlocked(issueNumber, lastFiredAt) {
  const comments = await listComments(issueNumber);
  return comments.some(
    (c) =>
      c.body?.trimStart().startsWith('BLOCKED:') &&
      (!lastFiredAt || new Date(c.created_at) > lastFiredAt),
  );
}

export async function recordFire(issueNumber, fireResponse) {
  const at = new Date().toISOString();
  const url = sessionUrl(fireResponse);
  const visible = url
    ? `Claude session launched: ${url}`
    : `Claude session launched.\n\n<details><summary>fire response</summary>\n\n\`\`\`json\n${JSON.stringify(fireResponse, null, 2)}\n\`\`\`\n</details>`;
  await gh(`/repos/${OWNER}/${REPO}/issues/${issueNumber}/comments`, {
    method: 'POST',
    body: { body: `${MARKER} fired_at=${at} -->\n${visible}` },
  });
  await setLabels(issueNumber, {
    add: ['claude:in-progress'],
    remove: ['claude:queued'],
  });
}

// Does a PR (open, merged, or closed) exist from this issue's work branch?
export async function prFor(issueNumber) {
  const head = `${OWNER}:${branchFor(issueNumber)}`;
  const prs = await gh(
    `/repos/${OWNER}/${REPO}/pulls?head=${encodeURIComponent(head)}&state=all&per_page=1`,
  );
  return prs[0] ?? null;
}
