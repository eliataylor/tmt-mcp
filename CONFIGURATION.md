# Configuration and operations

Setup beyond the [install steps](README.md#install): the project registry, deployment modes, the host orchestrator, and the environment variables.

## Tenant registry

`config/projects.json` is bind-mounted read-only and re-read on `SIGHUP`:

```bash
docker compose kill -s HUP webhook-server
```

```json
{
  "projects": [
    {
      "slug": "main-app",
      "repo": "my-org/primary-app",
      "default_branch": "main",
      "trigger_label": "agent:plan",
      "mention": "@dev-agent",
      "plan_folder": ".agent/plans",
      "agent_login": "dev-agent",
      "webhook_secret_env": "WEBHOOK_SECRET_MAIN_APP"
    }
  ]
}
```

| Field                                                  | Default                                                | Rule                                                                                                                                                               |
| ------------------------------------------------------ | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `plan_folder`                                          | `.agent/plans`                                         | Root for per-issue stage files at `{plan_folder}/{n}/PLAN.md` (and RESEARCH, UX, TEST, MONITOR). Must be tracked — gitignored folders make revision commits empty. |
| `webhook_secret_env`                                   | —                                                      | Required. HMAC is checked against that variable only. There is no shared `GITHUB_WEBHOOK_SECRET`. An unset variable fails closed.                                  |
| `trigger_label`                                        | `agent:plan`                                            | System Design / PLAN.md token string (``agent:plan`` in body/comment).                                                                                              |
| `execute_label`                                        | `agent:execute`                                        | Implement from PLAN.md; write TEST.md Instructions.                                                                                                                |
| `test_label`                                           | `agent:test`                                           | Re-run tests; write TEST.md Results.                                                                                                                               |
| `triage_label`                                         | `agent:triage`                                         | Triage mode.                                                                                                                                                       |
| `research_label` / `wireframe_label` / `monitor_label` | `agent:research` / `agent:wireframe` / `agent:monitor` | Optional stage files.                                                                                                                                              |

## Running without Docker

```bash
npm install
npm test
DB_PATH=./sqlite_data/shared/agent_queue.db PROJECTS_CONFIG=./config/projects.json npm run dev
```

`npm run dev` binds both listeners on `BIND_ADDRESS` (default `0.0.0.0`). Compose does not. See [SECURITY.md](SECURITY.md#running-the-server-outside-compose).

## Quick tunnels

A quick tunnel mints a new hostname every time it restarts, so you have to re-paste the webhook URL into each repo after each restart. Switch to a named tunnel if that becomes annoying.

## Deployment

| Mode             | When                                                                                                                                                                                                                                                                              |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shared (default) | One instance, every repo in the registry. The queue holds per-repo webhook secrets and `AGENT_POLL_SECRET`. The PAT, Neon key, blob token, and ephemeral `DATABASE_URL` stay on the orchestrator and in each clone's `.env.local`. Concurrency is one runner container per issue. |
| Isolated         | A real blast-radius or commingling split. `PROJECT_SLUG` rejects every other repo, including one listed in the same `projects.json`, and `/api/agent/poll` ignores a mismatched slug.                                                                                             |

```bash
cp .env .env.main-app     # set PROJECT_SLUG=main-app, CONTROL_HOST_PORT=3011, DATA_DIR=main-app
docker compose -p main-app --env-file .env.main-app \
  -f docker-compose.dev.yml -f docker-compose.project.yml up -d
```

Each isolated stack needs its own `CONTROL_HOST_PORT`, `DATA_DIR`, and tunnel hostname.

| Runner knob                 | Effect                                                                                                                                                                  |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Network                     | `tmt-agent-runners`, declared in compose and attached by the orchestrator's `docker run`. No route to the queue, cloudflared, or another runner.                        |
| `RUNNER_EGRESS_ALLOW_HOSTS` | Extra HTTPS names a setup command needs. A name that does not resolve aborts boot. The allowlist is resolved at orchestrator start; restart to pick up address changes. |
| Image                       | `npm run runner:build` after egress or entrypoint changes. The image carries `iptables`, `openssl`, and `cred-proxy.mjs`.                                               |
| `AGENT_POLL_SECRET`         | Never given to the runner.                                                                                                                                              |

Default-deny egress, the credential proxy, and the mount allowlist: [SECURITY.md](SECURITY.md#egress), [SECURITY.md](SECURITY.md#github-credential-proxy), [SECURITY.md](SECURITY.md#runner-sandbox).

## Host orchestrator

`orchestrator/` runs on the host, as you. It needs the Docker CLI. A containerized orchestrator would need the Docker socket.

```bash
cp config/orchestrator.example.json config/orchestrator.json
# copy the .env.orchestrator block out of .env.example, fill in the secrets
npm run runner:build
npm run orchestrator
```

Boot checks the queue health endpoint, `docker info`, the runner image, `git --version`, and every project's `local_path`, and exits if one fails. Herdr is probed and optional unless `HERDR_REQUIRED=true`.

The orchestrator polls only while under `MAX_CONCURRENT_TASKS`. Each task gets its own clone and runner container. How a task moves through clone, branch, PR, Neon, run, and relay is in [HOW_IT_WORKS.md](HOW_IT_WORKS.md#orchestrator).

### Agent backend

Per-project `agent` settings in `orchestrator.json` (merged over `defaults.agent`):

| Field | Default | Notes |
| --- | --- | --- |
| `backend` | `cursor` | `cursor` runs `cursor-agent`; `local` runs OpenCode 2 against a host OpenAI-compatible server. |
| `model` | — | Cursor model id, or the `/v1/models` id for local. Required when `backend` is `local`. |
| `llm_base_url` | — | Required for `local`. Docker-reachable base URL ending in `/v1` (e.g. `http://host.docker.internal:8080/v1`). |
| `setup_cmd` | — | Optional shell before the agent (npm is allowed through egress). |
| `timeout_ms` | — | Optional inner agent wall-clock timeout (`AGENT_TIMEOUT_SECONDS`). Omit/null → no wrapper. |
| `effort` | — | `off` \| `low` \| `medium` \| `high`. Local → `reasoning_budget_tokens` (off = budget `0`, not template `-rea off`). Omit → host/model default. Cursor ignores. |
| `generation.temperature` | — | Sent on local chat requests when set. Omit → model default. Cursor ignores. |
| `generation.max_output_tokens` | — | Local OpenCode `limit.output` + request `max_tokens` when set. Omit → OpenCode keeps its built-in 8192 bookkeeping limit without forcing `body.max_tokens`. Cursor ignores. |

Unset levers are omitted from the runner env and from OpenCode request bodies so the model or host `llama-server` defaults apply. Ship recommended values in `defaults.agent` (see `config/orchestrator.example.json`) for consistency.

Local setup, egress, and offline OpenCode hardening: [docs/LOCAL_LLM.md](docs/LOCAL_LLM.md).

To inspect reasoning, commands, and web requests after a run, see [DEBUG.md](DEBUG.md).

### Preview comments

Vercel reports deployments through GitHub's Deployments API. Each status's `environment_url` is that deployment's host and changes every push. The comment rewrites a host of that shape into the stable branch alias, using the project and scope already in the hostname:

```
demo-4z8ywkqd0-match-bear.vercel.app
→ demo-git-agent-issue-42-match-bear.vercel.app
```

No Vercel API key and no project ids in `config/orchestrator.json`. A host that is not a Vercel deployment URL is commented as GitHub reported it.

| Rule                     | Behavior                                                                                                                           |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| Lookup                   | Tip of the branch on origin (`git ls-remote`), not a stale local tracking ref. Deployments are filtered by that SHA.               |
| `PREVIEW_GRACE_MS`       | How long to wait for a deployment record. A repo with no hosting is dropped here.                                                  |
| `PREVIEW_TIMEOUT_MS`     | How long to wait for a final state. A build still running is commented with its state; the branch URL will serve it when it lands. |
| Failure                  | Commented, with a link to the log.                                                                                                 |
| Agent commits            | After an execute run the orchestrator pushes any commits the agent made but did not push (never forced), so a build can see them. |
| Nothing deployable       | If the branch only differs from the base under `.agent/`, the comment says so instead of linking a preview of the base branch.    |
| Not pushed               | If the agent's commits could not be pushed, the comment says the GitHub tip and the agent's tip differ.                           |
| Nothing found            | If the commit has no deployment after the grace window, the comment says so and points at the PR's Vercel comment and checks.     |
| `PREVIEW_COMMENTS=false` | Turns the feature off.                                                                                                             |
| Where                    | The issue. Vercel's bot already comments on the PR, and the issue is where the agent's other updates are.                          |
| Plan tasks               | No preview comment. They push only the plan file, so the deployment would preview the base branch.                                 |

Deployment Protection (Vercel Authentication, Password Protection, Trusted IPs) is a Vercel project setting. The comment still posts the URL.

### Progress signals (reactions and commit statuses)

Routine progress does not add comments. Execute and test runs signal progress without notifying the thread:

| Signal | When | Where |
| ------ | ---- | ----- |
| 👀 reaction (`eyes`) | A run is picked up | The command comment, or the issue when the body triggered it |
| 🚀 reaction (`rocket`) | The run succeeded | Same |
| 👎 reaction (`-1`) | The run failed | Same. GitHub has no ❌ reaction |
| Commit status `tmt-agent/execute` | After an execute run | The pushed commit: PR checks and the commit page |
| Commit status `tmt-agent/test` | After a test run | Same. `failure` when the Results say FAIL |

Execute writes its TEST Instructions to their own card, so test results never overwrite them. Test results are a separate card. Cards are edited in place, and GitHub's "Last edit" history shows what changed.

New comments are for things someone needs to act on: a test run that cannot start, a stage deploy result, and a preview URL for a new commit. A failed execute or test run shows as 👎 and its reason is in the queue, not in a comment.

### Operations

```bash
npm run reconcile                # table of recent GitHub triggers vs queue; --enqueue <row#> to ingest
npm run orchestrator:dry-run     # print every command and payload for a fixture, run nothing
npm run gc                       # report orphaned containers, old clones, unused volumes
npm run gc -- --older-than 3d --volumes --apply    # nothing is deleted without --apply
```

`scripts/dry-run-task.mjs` prints the resolved branch plan, the `docker run` argv, the rendered prompt, and the Neon request body. It does not touch the network, Docker, or git.

### Secrets on the host

Long-lived credentials default to `.env.orchestrator` (gitignored; `chmod 600`). They stay out of the queue container's `env_file`, which should hold only webhook secrets and `AGENT_POLL_SECRET`.

```bash
# SECRETS_FROM_KEYCHAIN=true reads these instead of the env file
security add-generic-password -s tmt-agent -a GITHUB_TOKEN -w
security add-generic-password -s tmt-agent -a CURSOR_API_KEY -w
security add-generic-password -s tmt-agent -a NEON_API_KEY -w
security add-generic-password -s tmt-agent -a POSTHOG_MCP_API_KEY -w
```

Use a fine-grained PAT on the agent's repos: `contents:write`, `pull_requests:write`, `issues:write`, `metadata:read`, and `statuses:write` (Commit statuses, for execute and test results on the pushed commit). Do not use your own personal token as `GITHUB_TOKEN`. It posts as you, and if `agent_login` is set to your login, the agent ignores your comments. Use a machine user or a GitHub App. What each store actually protects, and the choices that widen it: [SECURITY.md](SECURITY.md#configuration-that-changes-the-posture).

Optional PostHog MCP: a [personal API key](https://posthog.com/docs/api/personal-api-keys) with the **MCP Server** preset, `POSTHOG_MCP_API_KEY` in `.env.orchestrator`, and a `posthog` block per project in `config/orchestrator.json` (`project_id`, optional `organization_id`, `read_only` defaulting to true). Rebuild the runner image after changing `docker/agent-entrypoint.sh`.

## Inspecting the queue

### Local inspector UI

A read-only React app under `inspector/` loads the SQLite file into the browser (sql.js) — no auth, binds to `127.0.0.1` only, no outbound network.

```bash
npm run inspector
# http://127.0.0.1:5173
```

Open `sqlite_data/shared/agent_queue.db` via **Open file**, or **Load default** (Vite serves that path locally). Shared `from` / `to` URL params filter every view. Routes: `/tasks`, `/agg/by-author`, `/agg/by-action`, `/tunnel/hits`, `/tunnel/ips`.

Token rollups use the latest `token_usage` per task (overwritten each attempt). Reloading the file is how you refresh; WAL-only writes may not appear until checkpointed. Comfortable while the DB stays under ~50–100MB in memory.

For anything that matters, query `GET /api/agent/tasks` on the control listener instead of reading the SQLite file from the host. Why: [HOW_IT_WORKS.md](HOW_IT_WORKS.md#reading-the-queue).

## Environment

| Variable                                                                            | Purpose                                                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WEBHOOK_SECRET_*`                                                                  | HMAC secret for one repository, named by that project's `webhook_secret_env`                                                                                                                                                 |
| `AGENT_POLL_SECRET`                                                                 | Bearer token for the orchestrator endpoints                                                                                                                                                                                  |
| `PROJECTS_CONFIG`                                                                   | Registry path, default `/config/projects.json`                                                                                                                                                                               |
| `PROJECT_SLUG`                                                                      | Isolated mode only; pins the instance to one project                                                                                                                                                                         |
| `DB_PATH`, `PORT`                                                                   | SQLite file and webhook listen port                                                                                                                                                                                          |
| `CONTROL_PORT`                                                                      | Control listener port inside the container, default `3001`                                                                                                                                                                   |
| `CONTROL_HOST_PORT`, `DATA_DIR`                                                     | Compose-only: published loopback port and data subdirectory                                                                                                                                                                  |
| `CONTROL_ALLOWED_HOSTS`                                                             | Accepted `Host` values on the control listener                                                                                                                                                                               |
| `CONTROL_REQUIRE_LOOPBACK_PEER`                                                     | Also require a loopback peer IP; off by default because Docker Desktop rewrites it to the gateway                                                                                                                            |
| `LEASE_SECONDS`, `MAX_ATTEMPTS`, `RETRY_BACKOFF_SECONDS`, `REAPER_INTERVAL_SECONDS` | Queue behaviour                                                                                                                                                                                                              |
| `TUNNEL_METRICS_URL`                                                                | cloudflared metrics endpoint used to log the webhook URL                                                                                                                                                                     |
| `ADMIN_NOTIFY_URL`, `ADMIN_NOTIFY_TOKEN`                                            | Optional. Text POST for tunnel probes and leak alerts (a private ntfy topic). Empty records hits and sends nothing. The same values belong in `.env.orchestrator`. The topic path is a secret; the message is metadata only. |

Orchestrator variables live in `.env.orchestrator`. The annotated block is at the bottom of [`.env.example`](.env.example).
