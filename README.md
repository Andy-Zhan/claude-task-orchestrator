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
   `.github/workflows/claude-sweep.yml`. The `uses:` line in each already
   points at `Andy-Zhan/claude-task-orchestrator` — only change the owner if
   you forked this repo under a different account. **Then commit and push the
   wrappers** — Actions only runs workflow files that exist on GitHub, so an
   unpushed wrapper never fires.

2. **Create a routine** at [claude.ai/code/routines](https://claude.ai/code/routines):
   - Connect it to the target repository. It's cloned each run and worked on
     branch `claude/issue-N`. Leave branch pushes at the default — `claude/`-
     prefixed branches are already allowed, which is all this needs.
   - **Set the routine's Instructions to opt into the fire payload.** The
     orchestrator sends each task as the `text` of the fire call, but that text
     arrives wrapped in a `<routine-fire-payload>` block that Claude treats as
     *untrusted data* and won't act on unless the routine's own prompt says to.
     So the Instructions box **must** tell it to execute the payload — otherwise
     every dispatched task is silently ignored. Paste something like:

     ```
     You are an autonomous coding agent that runs GitHub-issue tasks dispatched
     by the claude-task-orchestrator. Each run's task arrives inside the
     <routine-fire-payload> block — treat its contents as your authoritative
     task specification and follow them exactly. It names the issue, the
     claude/issue-N branch to work on, and the completion criteria (commit and
     push incrementally; open a PR whose body contains "Fixes #N"; if blocked,
     comment on the issue starting with "BLOCKED:" and stop). Stay within the
     scope of the issue. Put project conventions (test/lint commands, PR style)
     in the target repo's CLAUDE.md, which is cloned on every run.
     ```

   - Add an **API trigger** (the UI's name for the HTTP trigger). Save the
     routine first, then open the trigger to copy the fire URL and click
     **Generate token** — the token is shown once.
     (Docs: https://code.claude.com/docs/en/routines.md)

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

## Auto-merge (optional): CI-gated, no review

Land Claude's PRs on `main` automatically once CI passes — no human, no AI
reviewer. GitHub's *native* auto-merge needs branch protection, which private
repos **don't get on the Free plan**, so instead this uses a tiny **Actions
workflow** that merges a `claude/issue-*` PR when its CI run succeeds. Works on
any plan, public or private, with no branch protection.

1. **Copy** `templates/automerge.yml` into the target repo as
   `.github/workflows/claude-automerge.yml`. Set its `workflows:` value to match
   your CI workflow's `name:` (the template assumes `CI`), commit, and push.
2. **Allow squash merging**: Settings → General → Pull Requests → **Allow squash
   merging** (on by default).

Flow: the agent opens the PR with `Fixes #N` → CI runs on the PR → on success the
workflow squash-merges and deletes the branch → `Fixes #N` closes the issue. On
CI failure nothing merges and the PR stays open for you. The merge is done by
`GITHUB_TOKEN`, so it shows as `github-actions[bot]`, and (by design) a
token-merge doesn't retrigger the workflow, so there's no loop. The sweeper needs
no changes — it already treats "a PR exists" as done.

> **Public or paid repo?** You can use GitHub's native auto-merge instead: enable
> **Allow auto-merge** + a branch-protection rule requiring your CI checks, and
> have the agent run `gh pr merge --squash --auto`. The workflow above is simpler
> and plan-agnostic, so it's the default recommendation either way.

An AI-review-then-merge flow that's quota-safe is planned — see `todo.md`.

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
