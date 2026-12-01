# How it works

Express + SQLite service that turns GitHub issue activity into tasks for a local coding agent. GitHub posts webhooks through a Cloudflare tunnel; the host orchestrator polls, leases a task, and reports the result.

| Piece            | Where it runs        | Job                                                       |
| ---------------- | -------------------- | --------------------------------------------------------- |
| `webhook-server` | Docker               | Verify the delivery, write `agent_tasks`                  |
| `cloudflared`    | Docker               | Publish the webhook listener only                         |
| orchestrator     | host, as you         | Lease, prepare the clone, start the runner, report status |
| agent runner     | Docker, one per task | Triage, plan, or execute                                  |

```
[ GitHub issue / comment ]
          |  webhook, HMAC-signed
[ cloudflared quick tunnel ]
          |
[ webhook-server (Docker) ] --- agent_tasks (SQLite, WAL)
          |  leased over localhost:3001
[ host orchestrator ] --> clone + Neon branch + Herdr pane
```

For commands and setup, see [README.md](README.md) and [MODES.md](MODES.md). For threat model and sandbox details, see [SECURITY.md](SECURITY.md).

## Admission

### Delivery

| Delivery                 | Result                                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------------------- |
| `issues.opened`, comment | Queued only when `author_association` is `OWNER`, `MEMBER`, or `COLLABORATOR`.                 |
| Repo not in the registry | `202`, logged, never queued. Not configurable.                                                 |
| No trigger matched       | `200` `{ "ignored": true }`, so GitHub does not retry.                                         |

### What becomes a task

Wake only from **text**: a backticked control token in the issue body (`issues.opened`) or a new comment. The agent must already be an **assignee**. GitHub labels and assign events do not start a run. `issues.reopened` is ignored (post a new comment with a token).

When several backticked tokens appear, prefer the **earliest Status stage**: triage → research → wireframe → plan → execute → test → stage → monitor.

| Event                                       | Condition                                              | Result                                     |
| ------------------------------------------- | ------------------------------------------------------ | ------------------------------------------ |
| `issues.opened`                             | body has ``agent:…`` and `agent_login` is assigned     | queue that mode                            |
| `issues.opened`                             | body has token but agent not assigned, or bare mention | sticky `mention_help` (no runner)          |
| `issues.reopened`                           | —                                                      | ignored — comment with a backticked token  |
| `issues.labeled` / `unlabeled` / `assigned` | —                                                      | ignored                                    |
| `issue_comment.created`                     | author is a `Bot`, or matches `agent_login`            | ignored — the agent must not answer itself |
| `issue_comment.created`                     | comment has ``agent:…`` and agent assigned             | queue that mode                            |
| `issue_comment.created`                     | token without assignee, or bare mention without token  | sticky `mention_help`                      |
| `issues.closed`                             | —                                                      | cancel that issue's pending tasks          |

**Wake gesture:** assign `agent_login`, then include a backticked token in the open body or a comment, e.g. ``agent:research` dig into conversion`. No `@mention` required. The orchestrator upserts a sticky `<!-- tmt:mention-help -->` card when the gesture is incomplete.

Pending tasks cancel when the issue **closes**. Removing labels does not cancel.

### Loop guard

| Loop guard                         | Why it matters                                                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Agent comments are ignored         | `Bot` and `agent_login` comments are ignored, which is what stops the agent answering itself.                                   |
| `GITHUB_TOKEN` must be the agent's | A personal token posts as you. Setting `agent_login` to that login drops your comments too. Use a machine user or a GitHub App. |

## Task context

Each task stores the raw delivery in `payload` and a normalized manifest in `context`. The manifest keeps the issue body, the triggering comment, and extracted references separate, and every reference records which of the two it came from:

```jsonc
{
  "schema_version": 1,
  "trigger":   { "event": "issue_comment", "action": "comment_created", "comment_id": 992 },
  "project":   { "slug": "main-app", "default_branch": "main" },
  "repo":      { "full_name": "my-org/primary-app", "clone_url": "...", "default_branch": "main" },
  "issue":     { "number": 42, "title": "...", "labels": [...],
                 "body": { "raw": "...", "task_list": [{ "checked": false, "text": "..." }] } },
  "trigger_comment": { "id": 992, "author": "...", "body": { "raw": "..." } },
  "references": {
    "files": [{ "path": "src/lib/foo.ts", "line_start": 10, "line_end": 20,
                "ref": "main", "permalink": "...", "via": "permalink",
                "source": "issue_body", "source_id": null }],
    "issues": [...], "pull_requests": [...], "commits": [...], "urls": [...], "code_blocks": [...]
  },
  "fetch": {
    "comments_url": "https://api.github.com/repos/my-org/primary-app/issues/42/comments",
    "comment_count": 7,
    "comments_included": 1,
    "note": "Only the triggering comment is embedded. Fetch comments_url for the full thread."
  }
}
```

| Fact               | Detail                                                                                                                                                                                                                                                                                                                  |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Thread             | A webhook never includes the comment thread. An `issues` event carries the body; an `issue_comment` event carries that one comment. `fetch` is the count and the URL. The agent loads the thread with GitHub MCP (`get_issue`, `get_issue_comments`), per [agent-instructions.md](.cursor/rules/agent-instructions.md). |
| `references.files` | Feeds the codebase scan. Paths come from blob permalinks, backticked paths with a `:10-20` suffix, bare path-shaped tokens (including stack traces), and `path=` on a code fence.                                                                                                                                       |

## Plan and stage commits

### Dual surface (file + sticky card)

Stage markdown (and wireframe-mode `wireframes/*.drawio`) on the branch is the source of truth. Every non-triage prompt includes an orchestrator-built **Stage folder** inventory of present/missing siblings so research, wireframes, SDD, and execute can read each other. After each revision the orchestrator **upserts** one sticky issue comment per kind (`<!-- tmt:card:PLAN -->`, etc.): visible summary + Needs from you, full file in a collapsed `<details>` block. Zero extra model tokens — the card is built from the file. Next runs should read the file, not the card.

### Commit flow

| Step              | Who          | What                                                                                                                                      |
| ----------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Branch + draft PR | orchestrator | First commit scaffolds the waking stage file under `.agent/plans/{n}/`.                                                                   |
| Edit              | agent        | That stage's allowlist only (usually one markdown file; wireframe also writes `wireframes/*.drawio`). No commit/push; no sticky-card edits. |
| Commit            | orchestrator | Revert other uncommitted edits; commit allowlisted paths; push.                                                                           |
| Issue card        | orchestrator | Upsert sticky comment (summary, asks, collapsed body, permalink).                                                                         |
| Later execute     | agent        | PLAN.md is the plan of record; consult UX/wireframes when present; also write TEST.md Instructions.                                       |

Mode ground rules live under [`orchestrator/prompts/`](orchestrator/prompts/); [`orchestrator/prompt.mjs`](orchestrator/prompt.mjs) assembles the shared framing. [`.cursor/rules/agent-instructions.md`](.cursor/rules/agent-instructions.md) is inlined into every mode.

## Queue and API

Every `/api/agent/*` route except the webhook requires `Authorization: Bearer $AGENT_POLL_SECRET`.

| Method | Path                             | Notes                                                                                                                                                                                       |
| ------ | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST` | `/api/agent/webhook`             | GitHub delivery. `X-Hub-Signature-256` over the raw body. Dedup key is `X-GitHub-Delivery`.                                                                                                 |
| `POST` | `/api/agent/poll`                | Lease the oldest eligible task. Body optional: `{ "project_slug": "main-app" }` or `{ "project_slugs": [...] }`, `{ "worker": "..." }`, `{ "lease_seconds": 1800 }`. Returns `{ "task": ... |
| `POST` | `/api/agent/tasks/:id/complete`  |                                                                                                                                                                                             |
| `POST` | `/api/agent/tasks/:id/fail`      | `{ "error": "..." }`. Re-queues with exponential backoff until `max_attempts`, then `failed`.                                                                                               |
| `POST` | `/api/agent/tasks/:id/heartbeat` | Extend the lease.                                                                                                                                                                           |
| `GET`  | `/api/agent/tasks`               | `?status=&project_slug=&limit=`                                                                                                                                                             |
| `GET`  | `/api/health`                    | SQLite version, journal mode, tenants, task counts. No bearer; the control-plane header checks still apply.                                                                                 |

### Two listeners

The tunnel proxies every path on the process it is pointed at. Poll and task routes are a second listener so they never share that hostname.

| Listener | Port                                | Reachable from               | Routes                                                     |
| -------- | ----------------------------------- | ---------------------------- | ---------------------------------------------------------- |
| Webhook  | 3000, **not published**             | cloudflared over `agent-net` | `POST /api/agent/webhook`                                  |
| Control  | 3001, published to `127.0.0.1` only | the host orchestrator        | `poll`, `tasks`, `complete`, `fail`, `heartbeat`, `health` |

Header checks (`Host`, `Origin`, `Sec-Fetch-Site`): [SECURITY.md](SECURITY.md#control-plane). GitHub `hooks` CIDR check: [SECURITY.md](SECURITY.md#admitting-work).

A unix socket would keep browsers from addressing the control plane. It does not cross Docker Desktop's VM boundary: a socket bound in the queue container on a bind mount shows up on the host as a socket inode over VirtioFS, but `node:http` `socketPath` and `curl --unix-socket` both fail with `ECONNREFUSED`. Same class of failure as the WAL `-shm` file under [Reading the queue](#reading-the-queue). The control plane is loopback TCP. `QUEUE_CONTROL_SOCKET` remains for a queue process running on the host.

### Leases

| Lease     | Behavior                                                                                                                  |
| --------- | ------------------------------------------------------------------------------------------------------------------------- |
| Duration  | `LEASE_SECONDS`. If the orchestrator dies, the reaper returns the task to `pending`, or `failed` once attempts are spent. |
| Per issue | One task in flight. A burst of comments cannot open two clones for the same issue.                                        |

`github_issue_id` is GitHub's internal id. Branch and clone names use `github_issue_number` (also `context.issue.number`).

### Reading the queue

The `.cursor/mcp.json` SQLite server points at `sqlite_data/` for debugging only. The container holds the file open in WAL mode across a Docker Desktop bind mount, and WAL coordinates readers through a `-shm` file that does not cross the macOS VM boundary reliably. Host-side reads can be stale or hit locking errors. Use `GET /api/agent/tasks` for anything that matters.

## Orchestrator

The loop is `setTimeout`, so a slow poll cannot overlap the next tick.

| Step          | Plan and execute                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Triage                                            |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Clone         | A `--mirror` cache per project, then `git clone --local` into `~/.tmt-agent/clones/<slug>-issue-<n>-<taskid>` (hardlinked). Each task has its own `.git` — a shared one lets `git gc` or `reset --hard` in one task corrupt its siblings, and a worktree would leave a `.git/worktrees` entry in the developer's checkout. Origin is a tokenless HTTPS URL; the runner's credential helper supplies the token. Host mirror fetch can use SSH via `clone_url` or `fetch_url` in `config/orchestrator.json`. | Same clone, read-only, left on the default branch |
| Branch        | `agent/issue-<n>` from the default branch, or checked out and fast-forwarded when it already exists                                                                                                                                                                                                                                                                                                                                                                                                        | skipped                                           |
| PR            | Plan-scaffold commit, push, draft PR (a normal PR when drafts are rejected), issue comment linking the PR and the plan file                                                                                                                                                                                                                                                                                                                                                                                | skipped                                           |
| Neon          | Projects with a `neon` block get an ephemeral branch off `parent_branch` and a `DATABASE_URL` in `.env.local`                                                                                                                                                                                                                                                                                                                                                                                              | skipped                                           |
| Run           | The container, in a Herdr pane when Herdr is up                                                                                                                                                                                                                                                                                                                                                                                                                                                            | yes                                               |
| Relay         | `/out/result.json` selects `complete` or `fail`. A heartbeat every `HEARTBEAT_INTERVAL_SECONDS` extends the lease. Status `canceled` (issue closed) stops the container.                                                                                                                                                                                                                                                                                                                                   | yes                                               |
| Plan revision | [Plan and stage commits](#plan-and-stage-commits)                                                                                                                                                                                                                                                                                                                                                                                                                                                          | skipped                                           |
| Preview       | Execute only. [Preview comments](CONFIGURATION.md#preview-comments)                                                                                                                                                                                                                                                                                                                                                                                                                                               | skipped                                           |

Herdr is probed at boot and is optional unless `HERDR_REQUIRED=true`.

Inspect reasoning, commands, and web requests after a run with [DEBUG.md](DEBUG.md).

## State and source layout

| State                                | Where                                                                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| Chat id and Neon branch id per issue | `~/.tmt-agent/state.json`, written by atomic rename. Losing it costs a fresh chat and a new database branch. |
| SQLite                               | 3.45+ for `jsonb()`. `src/db.mjs` asserts this at boot.                                                      |

```
src/            server.mjs db.mjs auth.mjs projects.mjs triggers.mjs
                context.mjs references.mjs queue.mjs tunnel.mjs
                net-guards.mjs github-meta.mjs access-log.mjs notify.mjs
orchestrator/   index.mjs config.mjs queue-client.mjs exec.mjs repo.mjs
                github.mjs neon.mjs taskdir.mjs prompt.mjs runner.mjs
                herdr.mjs state.mjs leak-alert.mjs
db/schema.sql            applied idempotently at boot
config/                  tenant registry (projects.json is gitignored)
docker/                  server image, agent-runner image, agent entrypoint
scripts/                 replay-delivery, dry-run-task, gc-agent-artifacts
tests/  fixtures/        node --test suite and GitHub payload fixtures
```
