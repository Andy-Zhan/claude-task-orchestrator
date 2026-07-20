# Claude Task Orchestrator

Turn GitHub issues into a task queue for Claude Code cloud sessions. Label an
issue `claude-task` and a Claude agent picks it up in an isolated cloud VM,
works on its own branch, and opens a PR — with automatic recovery when your
subscription's usage quota runs out. Your machine never needs to be on.

## How it works

```
you: open issue + label `claude-task`
        │
        ▼
[dispatch workflow]  fires your Claude Code routine's HTTP trigger
        │            → cloud session clones the repo, works on branch
        │              claude/issue-N, commits/pushes incrementally,
        │              opens a PR with "Fixes #N"
        ▼
[sweep workflow, every 30 min]
        - PR exists for the branch?          → label claude:in-review
        - session said "BLOCKED:"?           → label claude:blocked, wait for you
        - fired < STALE_HOURS ago?           → leave it alone (still working)
        - never fired / queued / stale?      → (re-)fire it
        - fire returns 429 (quota hit)?      → record Retry-After reset time,
                                               defer everything until after it
```

Quota-resume is the combination of the last two rules: task state lives in
issue labels/comments (durable), and the sweeper re-fires anything unfinished
once the recorded reset time has passed. Interrupted sessions restart from
their branch's last pushed commit, because the task prompt requires
incremental commit+push and "continue from the branch if it exists."

Parallelism is free: each issue gets its own cloud session in its own VM, so
concurrent tasks can't conflict (subject to your plan's routine-run caps).

## Repo layout (thin-wrapper pattern)

This repo is the single source of truth: `.github/workflows/` holds the
**reusable** workflows (`workflow_call`) and `scripts/` the logic. Target
repos carry only the two ~20-line wrappers from `templates/`, which call the
reusable workflows here. Iterate in this repo; every target repo pinned to
`@main` picks up changes on its next run. The reusable workflows locate this
repo via `github.job_workflow_ref`, so the scripts are checked out at the
same ref the wrapper pinned — wrappers and scripts can't drift apart.

## Setup

0. **Push this repo to GitHub** (once). Make it **public**, or if private:
   allow reuse under Settings → Actions → General → Access ("Accessible from
   repositories owned by ..."), and add an `ORCHESTRATOR_CHECKOUT_TOKEN`
   secret (a PAT with read access to this repo) in each target repo so the
   scripts checkout works.

Then, per target repo:

1. **Copy the wrappers** from `templates/` into the target repo as
   `.github/workflows/claude-dispatch.yml` and
   `.github/workflows/claude-sweep.yml`, replacing `YOUR_GITHUB_USER` with
   this repo's owner.

2. **Create a routine** at [claude.ai/code/routines](https://claude.ai/code/routines):
   - Connect it to this repository.
   - Add an **HTTP trigger** and copy the fire URL and bearer token it shows
     you. (Docs: https://code.claude.com/docs/en/routines.md)

3. **Add secrets to the target repo** (Settings → Secrets and variables →
   Actions) — the wrappers pass them through via `secrets: inherit`:
   - `ROUTINE_FIRE_URL` — the fire endpoint URL from step 2
   - `ROUTINE_TOKEN` — the bearer token from step 2

4. **Create the labels**:

   ```sh
   gh label create claude-task        --color 5319e7 --description "Queue this issue for a Claude agent"
   gh label create claude:queued      --color fbca04 --description "Waiting for quota/sweeper"
   gh label create claude:in-progress --color 0e8a16 --description "A Claude session is working on this"
   gh label create claude:in-review   --color 1d76db --description "Claude opened a PR"
   gh label create claude:blocked     --color d93f0b --description "Claude needs human input"
   ```

5. Make sure GitHub Actions is enabled for the repo.

## Usage

- **Add a task**: open an issue describing the work, add the `claude-task`
  label. A session fires within seconds; a comment on the issue links to it.
- **Track progress**: issue labels are the board (use a GitHub Project view
  over them for a Jira-style board). The work branch is `claude/issue-N`.
- **Review**: when the PR appears, review and merge — `Fixes #N` closes the
  issue automatically.
- **Unblock**: if an issue gets `claude:blocked`, read the agent's `BLOCKED:`
  comment, reply with what it needs in the issue body/comments, remove the
  `claude:blocked` label — the sweeper re-fires it (after the staleness
  window, or immediately if you re-add the `claude-task` label to trigger
  dispatch).

## Quota behavior

- A fire during quota exhaustion returns HTTP 429 with a `Retry-After`
  header. The scripts record that reset time in a repo Actions variable
  (`QUOTA_RESETS_AT`) and skip firing until it passes; the first sweep after
  the reset relaunches everything pending.
- If the variable can't be written (e.g. token permissions), everything still
  works — sweeps just retry every 30 minutes and eat a cheap 429 until the
  window resets.
- If your account has extra usage credits enabled, note that fires during
  exhaustion may **proceed on metered billing** instead of returning 429.
  Disable overage credits if you want "wait for reset" behavior.

## Tuning

- **Sweep frequency**: cron in the target repo's `claude-sweep.yml` wrapper
  (default 30 min; GitHub may delay scheduled runs by a few minutes).
- **Staleness window**: the `stale_hours` input in the sweep wrapper
  (default 3). A task fired longer ago than this with no PR is assumed dead
  and re-fired. Set it comfortably above your longest expected task.
- **Task prompt**: `taskPrompt()` in `scripts/lib.mjs` — add project-specific
  rules (test commands, code style, PR conventions) there or in the repo's
  `CLAUDE.md`.

## Known limitations

- No push notifications from cloud sessions — completion is detected by the
  sweeper finding the PR (worst case one sweep interval of lag). For instant
  signals, add "when done, POST to <your webhook>" to the task prompt.
- The fire endpoint's response shape may evolve; `recordFire()` logs the raw
  response into the issue comment if it can't find a session URL.
- Routine runs are capped per plan (daily caps + usage limits) — heavy
  parallel workloads may queue behind those caps.
- One session per issue at a time; the dedupe window (10 min) plus the
  staleness window prevent duplicate concurrent sessions on the same task.
