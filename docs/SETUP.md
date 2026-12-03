# Credentials & tunnel setup

Step-by-step guide for every secret and URL this project needs. When you finish, you will have:

| File | Holds |
| --- | --- |
| `.env` | Queue + tunnel: webhook HMAC secrets, `AGENT_POLL_SECRET`, `CLOUDFLARE_TUNNEL_TOKEN` |
| `.env.orchestrator` | Host agent credentials: `GITHUB_TOKEN`, `CURSOR_API_KEY`, optional Neon / PostHog / alerts |
| `config/projects.json` | Which repos the agent serves, and which `WEBHOOK_SECRET_*` name each uses |

Copy templates first, then fill values as you work through this guide:

```bash
cp .env.example .env
cp config/projects.example.json config/projects.json
# Host secrets live in a separate file (see .env.example “Host orchestrator” block)
touch .env.orchestrator && chmod 600 .env .env.orchestrator
```

Never commit the filled-in files. Prefer Keychain for long-lived host secrets later ([CONFIGURATION.md](../CONFIGURATION.md#secrets-on-the-host)).

---

## Checklist

| # | Value | Where it goes | Required |
| --- | --- | --- | --- |
| 1 | `WEBHOOK_SECRET_*` (one per repo) | `.env` + GitHub webhook “Secret” | Yes |
| 2 | `AGENT_POLL_SECRET` | `.env` **and** `.env.orchestrator` (same value) | Yes |
| 3 | `CLOUDFLARE_TUNNEL_TOKEN` | `.env` | Yes (named tunnel) |
| 4 | Public tunnel hostname → webhook URL | GitHub webhook “Payload URL” | Yes |
| 5 | `GITHUB_TOKEN` | `.env.orchestrator` | Yes |
| 6 | `CURSOR_API_KEY` | `.env.orchestrator` | Yes if any project uses Cursor (default) |
| 7 | `config/projects.json` fields | repo, `agent_login`, `webhook_secret_env` | Yes |
| 8 | `NEON_API_KEY` | `.env.orchestrator` | Only if a project has a `neon` block |
| 9 | `POSTHOG_MCP_API_KEY` | `.env.orchestrator` | Optional |
| 10 | `ADMIN_NOTIFY_URL` / `ADMIN_NOTIFY_TOKEN` | both env files | Optional |
| 11 | `GIT_AUTHOR_NAME` / `GIT_AUTHOR_EMAIL` | `.env.orchestrator` | Recommended |

---

## 1. Generate local secrets

These are not from a vendor dashboard — you mint them locally.

```bash
openssl rand -hex 32   # → paste as AGENT_POLL_SECRET (same in both env files)
openssl rand -hex 32   # → paste as WEBHOOK_SECRET_<YOUR_PROJECT> (one per repo)
```

| Variable | Rules |
| --- | --- |
| `AGENT_POLL_SECRET` | One shared bearer between the queue and the host orchestrator. Must match in both files. |
| `WEBHOOK_SECRET_*` | One secret **per repository**. The env var **name** must equal that project’s `webhook_secret_env` in `projects.json`. There is no shared fallback. |

Paste the same webhook secret into GitHub when you create the webhook (section 7).

> **Screenshot:** Terminal showing `openssl rand -hex 32` output ready to paste into `.env`
>
> ![Screenshot placeholder: openssl secret generation](images/openssl-secret.png)

---

## 2. Cloudflare named tunnel

**Service:** [Cloudflare Zero Trust — Tunnels](https://one.dash.cloudflare.com/)  
**Docs:** [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-apps/)

You need a domain on Cloudflare (nameservers pointing at Cloudflare) and a Zero Trust account. Compose runs `cloudflared` with a **named tunnel token** and expects a public hostname that routes to `http://webhook-server:3000` on the compose network.

### 2a. Create the tunnel and copy the Docker token

1. Open [Zero Trust → Networks → Tunnels](https://one.dash.cloudflare.com/).
2. **Create a tunnel** → connector type **Cloudflared**.
3. Name it (e.g. `tmt-agent`).
4. On the install step, choose **Docker**. Copy the long token after `--token` in the install command (starts with `eyJ…`).  
   That string is `CLOUDFLARE_TUNNEL_TOKEN` — **not** the tunnel UUID.
5. Skip running Cloudflare’s one-off `docker run`; this repo’s compose service uses the token instead.

```bash
# .env
CLOUDFLARE_TUNNEL_TOKEN=eyJ...
```

> **Screenshot:** Zero Trust → Create tunnel → Docker install command with the token highlighted
>
> ![Screenshot placeholder: Cloudflare Docker tunnel token](images/cloudflare-tunnel-token.png)

### 2b. Add a public hostname (your webhook base URL)

Still on the tunnel:

1. Open the tunnel → **Public Hostname** → **Add a public hostname**.
2. Choose a subdomain + your Cloudflare domain (e.g. `agent-hooks.example.com`).
3. Service type **HTTP**, URL:

   ```text
   http://webhook-server:3000
   ```

   Use the Compose **service name** `webhook-server`, not `localhost`. Both containers share `agent-net`.

4. Save. Cloudflare creates the DNS record.

Your GitHub **Payload URL** will be:

```text
https://<your-public-hostname>/api/agent/webhook
```

Example: `https://agent-hooks.example.com/api/agent/webhook`

> **Screenshot:** Public Hostname form — subdomain, domain, and `http://webhook-server:3000`
>
> ![Screenshot placeholder: Cloudflare public hostname route](images/cloudflare-public-hostname.png)

### Quick tunnel (optional, not recommended for daily use)

A quick tunnel mints a **new hostname on every restart**, so you must re-paste the webhook URL into every repo. Prefer the named tunnel above. Details: [CONFIGURATION.md — Quick tunnels](../CONFIGURATION.md#quick-tunnels).

---

## 3. GitHub agent account and token

**Service:** [GitHub](https://github.com/)  
**Token docs:** [Creating a personal access token](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)

Do **not** use your personal human account as the agent. Create (or reuse) a **machine user**, invite it as a collaborator with write access on each target repo, and set `agent_login` in `projects.json` to that user’s login.

### 3a. Machine user

1. Create a dedicated GitHub user (or GitHub App later).
2. Invite it to each repo with **Write** (or higher).
3. Put its login in `config/projects.json` as `agent_login` (and usually `mention`).

> **Screenshot:** Repo → Settings → Collaborators showing the agent user with write access
>
> ![Screenshot placeholder: GitHub agent collaborator](images/github-agent-collaborator.png)

### 3b. `GITHUB_TOKEN`

| Situation | Token type | Scopes / permissions |
| --- | --- | --- |
| Agent **owns** the repos | [Fine-grained PAT](https://github.com/settings/personal-access-tokens/new) | `contents:write`, `pull_requests:write`, `issues:write`, `metadata:read`, `statuses:write` |
| Agent is only a **collaborator** | [Classic PAT](https://github.com/settings/tokens/new) | Single scope: `repo` |

Fine-grained PATs only reach repos their resource owner **owns**, so a collaborator machine user needs a classic `repo` token. Blast radius is then “repos that account can access” — invite it to few.

```bash
# .env.orchestrator
GITHUB_TOKEN=ghp_...   # or github_pat_...
```

> **Screenshot:** GitHub “Generate new token” page with the required scopes selected
>
> ![Screenshot placeholder: GitHub PAT scopes](images/github-pat-scopes.png)

---

## 4. Cursor API key

**Service:** [Cursor Dashboard → API Keys](https://cursor.com/dashboard?tab=integrations)  
**Docs:** [API keys](https://cursor.com/docs/api)

Required when any project uses `agent.backend: cursor` (the default in `config/orchestrator.json`). Not needed for a local-only fleet ([docs/LOCAL_LLM.md](LOCAL_LLM.md)).

1. Open the [Cursor dashboard](https://cursor.com/dashboard) → **API Keys** (User or Team tab).
2. **New API Key** → name it (e.g. `tmt-agent`) → create.
3. Copy the key immediately (`crsr_…`); it is shown once.

```bash
# .env.orchestrator
CURSOR_API_KEY=crsr_...
```

> **Screenshot:** Cursor dashboard → API Keys → New API Key dialog
>
> ![Screenshot placeholder: Cursor API key creation](images/cursor-api-key.png)

---

## 5. Register projects (`config/projects.json`)

Copy from the example and edit each project:

| Field | Purpose |
| --- | --- |
| `slug` | Short id used by the orchestrator config and isolated mode |
| `repo` | `owner/name` GitHub coordinates |
| `default_branch` | Base branch for PRs / stage |
| `agent_login` | Machine user login from section 3 |
| `webhook_secret_env` | **Exact** name of the env var in `.env` holding that repo’s HMAC secret |
| `mention` | How humans refer to the agent in comments (informational) |

Also set matching entries in `config/orchestrator.json` (`local_path`, optional `neon` / `posthog` / `stage_*`) — see [CONFIGURATION.md](../CONFIGURATION.md).

> **Screenshot:** Edited `projects.json` with `repo`, `agent_login`, and `webhook_secret_env` highlighted
>
> ![Screenshot placeholder: projects.json](images/projects-json.png)

---

## 6. GitHub webhook (per repository)

**Docs:** [Creating webhooks](https://docs.github.com/en/webhooks/using-webhooks/creating-webhooks)

For **each** repo in `projects.json`:

1. Repo → **Settings → Webhooks → Add webhook**.
2. **Payload URL:** `https://<your-tunnel-hostname>/api/agent/webhook` (from section 2b).
3. **Content type:** `application/json`.
4. **Secret:** the same random value you put in `.env` for that repo’s `WEBHOOK_SECRET_*`.
5. Events: select **Let me select individual events** → enable **Issues** and **Issue comments** only.
6. Save. GitHub will POST a ping; a healthy stack returns success.

> **Screenshot:** GitHub Add webhook form with Payload URL, content type, secret, and Issues / Issue comments checked
>
> ![Screenshot placeholder: GitHub webhook settings](images/github-webhook.png)

---

## 7. Optional services

### Neon (database branches per issue)

**Service:** [Neon Console → API keys](https://console.neon.tech/app/settings/api-keys)  
**Docs:** [Neon API keys](https://neon.tech/docs/manage/api-keys)

Only if a project has a `neon` block in `config/orchestrator.json`.

1. Create an API key in the Neon console.
2. Put it in `.env.orchestrator` as `NEON_API_KEY` (host only — never reaches a runner).
3. Set `project_id`, `parent_branch`, and `init_source` on that project’s orchestrator entry.

> **Screenshot:** Neon console API keys page
>
> ![Screenshot placeholder: Neon API key](images/neon-api-key.png)

### PostHog MCP (optional analytics tools in the runner)

**Service:** [PostHog → Personal API keys](https://app.posthog.com/settings/user-api-keys)  
**Docs:** [Personal API keys](https://posthog.com/docs/api/personal-api-keys)

1. Create a personal API key with the **MCP Server** preset.
2. Set `POSTHOG_MCP_API_KEY` in `.env.orchestrator`.
3. Add a `posthog` block per project in `orchestrator.json` (`project_id`, optional `organization_id`, `read_only` defaulting to true).

> **Screenshot:** PostHog create personal API key with MCP Server preset
>
> ![Screenshot placeholder: PostHog MCP API key](images/posthog-mcp-api-key.png)

### Admin alerts (ntfy or compatible)

Optional. Same values in `.env` and `.env.orchestrator`.

```bash
ADMIN_NOTIFY_URL=https://ntfy.sh/<long-random-topic>
ADMIN_NOTIFY_TOKEN=   # optional Bearer if your server requires it
```

The topic path is a secret. Empty URL = record tunnel hits locally, send nothing.

> **Screenshot:** ntfy topic or notify URL configuration (optional)
>
> ![Screenshot placeholder: admin notify URL](images/admin-notify.png)

### Git author (recommended)

Vercel may reject preview deploys whose commit author is not a real mailbox. Use an address verified on the **agent** GitHub account:

```bash
# .env.orchestrator
GIT_AUTHOR_NAME=tmt-agent
GIT_AUTHOR_EMAIL=agent@example.com
```

---

## 8. Assemble the env files

### `.env` (queue + tunnel)

Minimum:

```bash
WEBHOOK_SECRET_MAIN_APP=<openssl value matching that project's webhook_secret_env>
AGENT_POLL_SECRET=<openssl value>
CLOUDFLARE_TUNNEL_TOKEN=eyJ...
# Leave TUNNEL_METRICS_URL empty for a named tunnel
```

### `.env.orchestrator` (host)

Minimum for the default Cursor fleet:

```bash
AGENT_POLL_SECRET=<same as .env>
GITHUB_TOKEN=ghp_...
CURSOR_API_KEY=crsr_...
GIT_AUTHOR_NAME=tmt-agent
GIT_AUTHOR_EMAIL=agent@example.com
QUEUE_CONTROL_HOST=127.0.0.1
QUEUE_CONTROL_PORT=3001
```

Full annotated list: [`.env.example`](../.env.example).

---

## 9. Verify

After [Install](../README.md#install) (compose up + orchestrator):

1. Tunnel status in Zero Trust shows **Healthy**.
2. GitHub webhook deliveries show green checkmarks (Recent Deliveries).
3. Assign `agent_login` on a test issue, comment `` `agent:triage` ``, and confirm a task appears (orchestrator logs or inspector).

If something fails closed, start with [SECURITY.md](../SECURITY.md) and [DEBUG.md](../DEBUG.md).
