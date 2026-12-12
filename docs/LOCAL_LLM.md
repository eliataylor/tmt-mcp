# Local LLM runner (OpenCode → llama-server)

Run agent tasks against a **host** OpenAI-compatible server (`llama.cpp` `llama-server` or mistral.rs) instead of Cursor cloud. Cursor remains the default backend.

Privacy scope: model tokens stay on your machine. GitHub (via the credential proxy), optional npm `setup_cmd`, and the webhook tunnel still need network.

## Model (documented default)

**DeepSeek-R1-Distill-Qwen-14B** at **64k context**. Fits an M3 Max 36 GB class machine more comfortably than a 32B@64k load.

1. Install [llama.cpp](https://github.com/ggml-org/llama.cpp) (Homebrew `llama.cpp` or build from source).
2. Download a GGUF (example Hugging Face path — pick a quant that fits your RAM):

   ```bash
   # example; replace with the file you actually download
   huggingface-cli download \
     bartowski/DeepSeek-R1-Distill-Qwen-14B-GGUF \
     DeepSeek-R1-Distill-Qwen-14B-Q5_K_M.gguf \
     --local-dir ~/models/deepseek-r1-14b
   ```

3. Start the server bound so Docker can reach it (not only loopback if you use the bridge gateway IP):

   ```bash
   llama-server \
     -m ~/models/deepseek-r1-14b/DeepSeek-R1-Distill-Qwen-14B-Q5_K_M.gguf \
     -c 65536 \
     --port 8080 \
     --host 0.0.0.0 \
     --jinja \
     --reasoning-budget 256
   ```

   R1 distills emit a long `reasoning_content` chain before `content`. Cap it with
   `--reasoning-budget N` (server-wide) or per request via the prompt script. Without a
   budget, a small `max_tokens` often finishes as `length` with empty `content`.
   Temperature mainly affects sampling quality (DeepSeek suggests ~0.6 for R1); it does
   not turn thinking off.

4. Confirm:

   ```bash
   curl -s http://127.0.0.1:8080/v1/models | jq .
   ```

   Use the `id` from that list as `agent.model` below.

5. Optional one-shot prompt (picks the first `/v1/models` id unless `--model` is set):

   ```bash
   npm run llm:prompt -- --reasoning-budget 64 "Say hello in one short sentence."
   npm run llm:prompt -- --verbose "Explain webhooks in two sentences."
   ```

## Orchestrator config

In `config/orchestrator.json` for a project (or under `defaults.agent`):

```json
"agent": {
  "backend": "local",
  "model": "<id-from-/v1/models>",
  "llm_base_url": "http://host.docker.internal:8080/v1",
  "setup_cmd": "npm ci",
  "timeout_ms": 900000,
  "effort": "medium",
  "generation": {
    "temperature": 0.6,
    "max_output_tokens": 8192
  }
}
```

`effort` is injected per run as OpenCode model `body.reasoning_budget_tokens` (`off`→0, `low`→64, `medium`→256, `high`→1024). That is a budget cap, not llama-server `-rea off`. Omit `effort` to leave the host `--reasoning-budget` (or unlimited) alone. Omit `generation` keys to leave model defaults alone.

### Reachability from the runner

| Host OS / Docker | Suggested `llm_base_url` |
| --- | --- |
| Docker Desktop (Mac/Windows) | `http://host.docker.internal:8080/v1` |
| Linux bridge | `http://172.28.0.1:8080/v1` (runner network gateway) |

Local runs map `host.docker.internal` to Docker’s `host-gateway` and open **only** that IP’s LLM port in egress. Cursor-only fleets still blackhole the host gateway names.

Optional: set `LLAMA_SERVER_API_KEY` in `.env.orchestrator` if your server checks a key. Otherwise the runner injects a short dummy value (`local`).

`CURSOR_API_KEY` is required only when at least one registered project uses `backend: "cursor"` (the default).

## What the runner does

- Image includes pinned **OpenCode 2** (`@opencode/cli`) and **ripgrep**.
- Entrypoint writes `~/.config/opencode/opencode.json` (not into the clone): single `local-llama` provider, webfetch/websearch denied, baked `github-mcp-server`, optional PostHog MCP when configured.
- Offline-leaning env: `OPENCODE_DISABLE_MODELS_FETCH`, `OPENCODE_DISABLE_AUTOUPDATE`, `OPENCODE_DISABLE_SHARE`, `OPENCODE_PURE`, etc.
- Egress: GitHub only via the credential proxy; npm allowed for `setup_cmd`; Cursor / OpenCode catalog hosts are **not** on the allowlist for local-only fleets; LLM TCP port allowed explicitly.

Rebuild after pulling these changes:

```bash
npm run runner:build
```

## Smoke check

1. Start `llama-server` as above.
2. Set one project to `backend: "local"` with a valid `llm_base_url` / `model`.
3. Trigger ``agent:triage`` (or a dry-run path you already use).
4. Expect runner logs to show `starting opencode`, and `llama-server` to log `/v1/chat/completions`.
5. Confirm there is no successful DNS/TCP to `models.opencode.ai`, `opncd.ai`, or Cursor API hosts from the runner.

## Limits

- Not a full airgap. Webhook, GitHub API, and npm remain.
- Local tool-calling quality is the hard limit for execute stages; triage/plan are the safer first milestones.
- Re-audit OpenCode flags when bumping `OPENCODE_VERSION` in `docker/agent-runner.Dockerfile`.
