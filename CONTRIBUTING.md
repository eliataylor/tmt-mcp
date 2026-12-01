# Contributing

Issues and pull requests are welcome. Start with `npm test`; it needs no network or Docker.

## Development

```bash
npm install
npm test                                   # node --test, no network or Docker needed
npm run replay                             # full loop against a running server
node scripts/replay-delivery.mjs --fixture issue_comment.created.json --event issue_comment
node scripts/replay-delivery.mjs --leave-pending   # queue a task for the real orchestrator
```

`scripts/replay-delivery.mjs` signs a fixture, delivers it, checks that the redelivery is deduplicated, then polls, heartbeats, and completes. No GitHub and no tunnel.

Run `npm run dev` for a local server without Docker. See [CONFIGURATION.md](CONFIGURATION.md#running-without-docker).

## Where to start

- **Mode prompts** in `orchestrator/prompts/`, which set what each stage writes and when it is done. The behavior is described in [MODES.md](MODES.md).
- **Trigger rules** in `src/triggers.mjs`, covered by `tests/triggers.test.mjs`.
- **Inspector UI** under `inspector/`, a read-only view of the queue.

The source layout is in [HOW_IT_WORKS.md](HOW_IT_WORKS.md#state-and-source-layout).

## Security-sensitive changes

Changes to admission, the runner sandbox, or credentials should be checked against [SECURITY.md](SECURITY.md) before you open a pull request.
