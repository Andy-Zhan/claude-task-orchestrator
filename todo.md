# TODO

## Route AI code review through the sweeper's API fire (quota-safe)

**Status:** planned. Today there is no AI review — the coding agent auto-merges
its own PR gated on CI (see README → "Auto-merge"). This item adds an AI review
that *inherits the orchestrator's quota-resume machinery* instead of relying on
a GitHub-triggered review routine.

### Why not a GitHub-triggered review routine

A GitHub-triggered routine is fired by Anthropic's infra, outside `scripts/`.
The quota-resume logic (429 → record `Retry-After` in `QUOTA_RESETS_AT` →
re-fire on the next sweep) only wraps our **API fires** (`fireRoutine()` + the
sweeper loop). So if a GitHub-triggered review hits quota:

- the `pull_request` webhook event is **dropped, not replayed** (events beyond
  the cap are discarded until the window resets), or
- the session dies **mid-review**,

and either way the PR stalls at `claude:in-review` with **no retry and no
visibility**. The merge itself fails closed (nothing lands), but the task is
silently stuck.

### Design

- Add `scripts/review-pr.mjs` (or fold into `sweep.mjs`): when the sweeper finds
  a PR for `claude/issue-N`, fire a dedicated **review routine via its API
  trigger** — new secrets `REVIEW_ROUTINE_FIRE_URL` / `REVIEW_ROUTINE_TOKEN` —
  passing the PR number / diff context as the fire `text`.
- Reuse `fireRoutine()` so a 429 records `QUOTA_RESETS_AT` and the next sweep
  retries after reset — the same self-healing path as dispatch.
- Track review state in labels (e.g. `claude:reviewing` → `claude:in-review` on
  merge, or `claude:changes-requested` on rejection) so a stalled review is
  visible and re-fireable.
- Review routine prompt: review the diff against the issue; on pass run
  `gh pr merge --squash --auto --delete-branch`; on fail post actionable review
  comments and label for a human.

### Open questions

- One review routine reused across repos vs per-repo.
- Self-approval: a routine acts as your GitHub identity, so gate on required CI
  checks, not required reviews (GitHub won't let you approve your own PR).
- Dedupe: don't re-fire a review while one is in flight — mirror the dispatch
  dedupe window (`DEDUPE_MINUTES`).
