# Connect your Task Manager to your IDE

**Collaborative, controlled vibe coding and development.** GitHub Issues can wait your IDE and work with your local agents to ask, plan and execute - always in it's own branch for you to review and merge.  

***HOW:*** Assign the agent to an issue, then include any of the trigger commands below to execute a task. The agent works in its own sandboxed container on a branch and comments back to the issue. 

- **Controlled.** Only write git collaborators can trigger the agent on issues with a designated github user - default [https://github.com/tmt-agent](github.com/tmt-agent) -  assigned to the issue. All commands are logged to your local sqlite audit table tracking token spends per user / command / issue. All planning is documented as markdown in as new branch for that issue. When you execute, everything runs in a fully containizer sandbox.
- **Collaborative.** Research, plans, wireframes, and test results are markdown files in your repo, reviewed like any other code. Each one gets a summary card on the issue. Build work lands on its own branch with a draft PR and a preview link.
- **Works with your stack.** Runs use the Cursor agent. Each issue can get its own Neon database branch. Vercel previews and optional host deploys close the loop.

## Install

You need Docker and Node.js.

1. **Configure.**
   ```bash
       cp .env.example .env                                    # fill in the secrets
       openssl rand -hex 32                                    # one per repo webhook secret, plus AGENT_POLL_SECRET
       cp config/projects.example.json config/projects.json    # your repo, agent login, and webhook secret name
   ```
2. **Start the webhook server.**
   ```bash
       docker compose -f docker-compose.dev.yml up -d --build
       docker compose -f docker-compose.dev.yml logs -f webhook-server
   ```
   ```
   The log prints the public webhook URL once the tunnel is up.
   ```
3. **Add the webhook to each repo.** Go to **Settings → Webhooks**, set the content type to `application/json`, paste the URL and the matching secret, and select the **Issues** and **Issue comments** events.
4. **Start the host orchestrator.** It runs the agent on your machine, so it needs the Docker CLI and your credentials.
   ```bash
       npm install
       cp config/orchestrator.example.json config/orchestrator.json
       # create .env.orchestrator with the "Host orchestrator" variables from .env.example (see the table below)
       set -a; source .env.orchestrator; set +a
       npm run runner:build
       npm run orchestrator
   ```
   ```
   Set these in `.env.orchestrator`. Uncomment each line you fill in. Keep them out of `.env`, which is the queue container's file.
   ```

| Variable | Required | Notes |
| --- | --- | --- |
| `AGENT_POLL_SECRET` | Yes | Same value as in `.env`. |
| `GITHUB_TOKEN` | Yes | The agent account's token, never your own. If the agent is only a collaborator on the repos, use a classic token with the single `repo` scope. Fine-grained tokens only reach repos the account owns. |
| `CURSOR_API_KEY` | Yes | The Cursor API key the agent runs with. |
| `NEON_API_KEY` | If a project has a `neon` block | Stays on the host and never reaches a runner. |
| `POSTHOG_MCP_API_KEY` | No | PostHog MCP for runners, read-only by default. |
| `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL` | No | Author for the agent's commits. |
| `ADMIN_NOTIFY_URL`, `ADMIN_NOTIFY_TOKEN` | No | Leak alerts. Same values as in `.env`. |

The orchestrator fails at startup if `AGENT_POLL_SECRET`, `GITHUB_TOKEN`, or `CURSOR_API_KEY` is missing. It runs until you stop it with Ctrl+C, so keep its terminal open.

A quick tunnel gets a new URL every time it restarts, so you must re-paste the webhook URL. See [CONFIGURATION.md](CONFIGURATION.md#quick-tunnels) for a stable URL. Other setup options are in [CONFIGURATION.md](CONFIGURATION.md).

## Trigger Commands

To run a command, **assign the agent to the issue**, then write its token in backticks in the issue body or in a new comment.

| Command            | Stage            | What it does                                                                                          |
| ------------------ | ---------------- | ----------------------------------------------------------------------------------------------------- |
| `agent:triage`     | Triage           | Posts a rough estimate and the related issues and files. No branch, no PR.                            |
| `agent:research`   | Research         | Writes `RESEARCH.md`: hypothesis, evidence, and a kill, support, or unclear conclusion.               |
| `agent:wireframe`  | Wireframes       | Writes `UX.md` and draw.io wireframes for the flow.                                                   |
| `agent:plan`        | System design    | Writes `PLAN.md`, the plan of record that execution follows.                                          |
| `agent:execute`    | Execute          | Implements the plan on `agent/issue-<n>`, opens a preview, and writes the TEST instructions.          |
| `agent:test`       | Test             | Runs the TEST instructions and records the results.                                                   |
| `agent:stage`      | Stage (optional) | Merges the task branch into your stage branch and runs your deploy commands on the host.              |
| `agent:monitor`    | Monitor          | After ship, compares production analytics to the hypothesis and recommends ship, iterate, or revert. |

What each command writes and how it behaves in detail is in [MODES.md](MODES.md).

Rules:

- Assigning the agent alone does nothing. The command must be in the body or a new comment.
- If the agent is not assigned, it replies with a help comment instead of running.
- Only write collaborators (`OWNER`, `MEMBER`, `COLLABORATOR`) can trigger the agent.
- If a comment contains several commands, the earliest stage wins: triage → research → wireframe → plan → execute → test → stage → monitor.
- Closing the issue cancels its pending runs. Removing labels does not.
- Reopening an issue does not trigger the agent. Post a new comment with a command.

A typical run goes triage, research, wireframes, system design, execute, test, then optional stage and monitor. Each step is one comment.

## Contributing

Issues and pull requests are welcome. Run `npm test` first; it needs no network or Docker. See [CONTRIBUTING.md](CONTRIBUTING.md) for the development loop and good places to start. Changes to admission, the runner sandbox, or credentials should be checked against [SECURITY.md](SECURITY.md) first.
