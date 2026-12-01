# Modes

Each trigger command runs one mode. The commands are listed in the [README](README.md#trigger-commands).

## Modes

| Mode              | Token (backticked) | Deliverable                                        | Writes                                                     |
| ----------------- | ------------------ | -------------------------------------------------- | ---------------------------------------------------------- |
| **Triage**        | `agent:triage`     | Estimate + related issues/files                    | 1 short comment (no `.agent/plans`)                        |
| **Research**      | `agent:research`   | `.agent/plans/{n}/RESEARCH.md`                     | 1 file commit + sticky card                                |
| **Wireframes**    | `agent:wireframe`  | `.agent/plans/{n}/UX.md` + `wireframes/*.drawio`   | UX.md + draw.io files + sticky card                        |
| **System design** | `agent:plan`        | `.agent/plans/{n}/PLAN.md` (execute SoT)           | 1 file commit + sticky card                                |
| **Execute**       | `agent:execute`    | Product code + TEST.md Instructions                | Agent commits product; orchestrator publishes Instructions card |
| **Test**          | `agent:test`       | TEST.md Results                                    | 1 file commit + sticky card                                |
| **Stage**         | `agent:stage`      | Land task branch on `default_branch` + host deploy | Orchestrator only (no Cursor runner); optional per project |
| **Monitor**       | `agent:monitor`    | `.agent/plans/{n}/MONITOR.md`                      | 1 file commit + sticky card                                |

Research, wireframes, system design, test, and monitor each keep their output in a markdown file under `.agent/plans/{n}/`. The orchestrator commits that file and posts a sticky card to the issue with its summary, open questions, and full text. Later runs read the file, not the card.

## Triage mode

Read the thread and the code, post one short comment with a rough estimate and any obvious related issues or files. No branch, pull request, or database branch: a clone, a container, and an API write. The clone stays on the default branch so it does not show another task's unmerged `agent/issue-<n>` work.

```
**Estimate:** 4-8h
**Related:** #12, #34
**Files:** `src/foo.ts`, `src/bar/baz.ts`
```

| Rule               | Behavior                                                                                                                                        |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Shape              | Short comment. Drop any line that does not apply.                                                                                               |
| Estimate           | Rough implementation time for one engineer who knows the codebase (`2-4h`, `1-2d`, or `unknown`).                                               |
| Related            | Bare `#<number>` when a file, route, or flow is shared. GitHub records the back-reference. The agent does not comment on the other issue.       |
| Files              | Paths in the checkout that clearly belong to this work.                                                                                         |
| Re-run             | Comment ``agent:triage`` again while the agent is assigned.                                                                                     |
| No push            | `remote.origin.pushurl` is `read-only://triage-tasks-do-not-push` (no git transport). Fetch URL stays HTTPS so tooling can still name the repo. |
| No self-escalation | Control tokens stay off-limits for the agent to invent; only triage may apply ordinary (non-control) labels.                                    |

Push URL and admitting work: [SECURITY.md](SECURITY.md#runner-sandbox), [SECURITY.md](SECURITY.md#admitting-work).

## System design mode (`agent:plan`)

The agent writes `.agent/plans/{n}/PLAN.md`. Execute treats that file as the plan of record, and reads `UX.md` and the wireframes when they exist. Execute also writes the TEST instructions.

Plan commits push only markdown, so skip preview and CI runs for `.agent/plans/**` when you do not need them:

- **Vercel:** an Ignored Build Step such as `git diff --quiet HEAD^ HEAD -- . ':(exclude).agent/plans'` (exit 0 skips the build).
- **GitHub Actions:** `paths-ignore: ['.agent/plans/**']` on `push` / `pull_request` triggers.

## Stage deploy mode (`agent:stage`)

Optional: set `stage_label` in `projects.json` and `stage_urls` + `stage_deploy` in `orchestrator.json` (see examples). Only then does ``agent:stage`` wake. Project fields are in [CONFIGURATION.md](CONFIGURATION.md#tenant-registry).

The **host orchestrator** (not the Docker runner) fetches the task branch the agent already pushed, merges it into `default_branch` (e.g. `stage`), pushes, fast-forward-pulls `local_path`, then runs each `stage_deploy` command (e.g. Cloud Run + React upload). `--prod` in deploy argv is rejected. Deploy credentials stay on the host with your existing `.env.private` / `gcloud` auth.
