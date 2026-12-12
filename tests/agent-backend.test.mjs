import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { describe } from 'node:test';
import { spawnSync } from 'node:child_process';

import {
  AGENT_BACKENDS,
  AGENT_EFFORTS,
  EFFORT_REASONING_BUDGET,
  LOCAL_OPENCODE_DENY_HOSTS,
  LOCAL_OPENCODE_ENV,
  agentLeverEnv,
  agentLeversFromEnv,
  buildOpenCodeConfig,
  collectBackendRequirements,
  effortToReasoningBudget,
  localOfflineEnv,
  mergeGeneration,
  normalizeAgentLevers,
  normalizeBackend,
  normalizeEffort,
  parseLlmBaseUrl,
  timeoutMsToSeconds,
} from '../orchestrator/agent-backend.mjs';
import { mergeProject } from '../orchestrator/config.mjs';
import { runnerSecrets } from '../orchestrator/cred-proxy-host.mjs';
import { allowlistHosts, directNoProxy, renderEgressScript } from '../orchestrator/egress.mjs';

describe('agent backend', () => {
  test('defaults to cursor and rejects unknown backends', () => {
    assert.equal(normalizeBackend(undefined), 'cursor');
    assert.equal(normalizeBackend('LOCAL'), 'local');
    assert.deepEqual(AGENT_BACKENDS, ['cursor', 'local']);
    assert.throws(() => normalizeBackend('ollama'), /cursor\|local/);
  });

  test('parses llm_base_url and requires it for local projects', () => {
    const endpoint = parseLlmBaseUrl('http://172.28.0.1:8080/v1');
    assert.equal(endpoint.host, '172.28.0.1');
    assert.equal(endpoint.port, 8080);
    assert.equal(endpoint.isIp, true);
    assert.throws(() => parseLlmBaseUrl(''), /required/);
    assert.throws(() => parseLlmBaseUrl('ftp://x'), /http\(s\)/);

    const req = collectBackendRequirements([
      { slug: 'a', agent: { backend: 'cursor', model: 'auto' } },
      {
        slug: 'b',
        agent: {
          backend: 'local',
          model: 'deepseek-r1',
          llm_base_url: 'http://host.docker.internal:8080/v1',
        },
      },
    ]);
    assert.equal(req.needsCursor, true);
    assert.equal(req.needsLocal, true);
    assert.equal(req.llmEndpoints.length, 1);
    assert.equal(req.llmEndpoints[0].host, 'host.docker.internal');
  });

  test('OpenCode config pins local provider, denies web tools, and uses baked github-mcp-server', () => {
    const config = buildOpenCodeConfig({
      llmBaseUrl: 'http://172.28.0.1:8080/v1',
      modelId: 'DeepSeek-R1-Distill-Qwen-14B',
      githubEnv: {
        GITHUB_TOOLSETS: 'repos,issues',
        GITHUB_LOCKDOWN_MODE: '1',
        GITHUB_PERSONAL_ACCESS_TOKEN: 'tmt-dummy-github-token',
        SSL_CERT_FILE: '/etc/ssl/tmt/ca.crt',
      },
    });
    assert.equal(config.update, 'disable');
    assert.equal(config.model, 'local-llama/DeepSeek-R1-Distill-Qwen-14B');
    assert.equal(
      config.providers['local-llama'].package,
      '@opencode/ai/providers/openai-compatible'
    );
    assert.equal(config.providers['local-llama'].settings.apiKey, '{env:LLAMA_SERVER_API_KEY}');
    assert.equal(config.providers['local-llama'].models['DeepSeek-R1-Distill-Qwen-14B'].limit.context, 65536);
    assert.equal(config.providers['local-llama'].models['DeepSeek-R1-Distill-Qwen-14B'].limit.output, 8192);
    assert.equal(
      Object.hasOwn(config.providers['local-llama'].models['DeepSeek-R1-Distill-Qwen-14B'], 'body'),
      false
    );
    assert.deepEqual(config.mcp.servers.github.command, ['github-mcp-server', 'stdio']);
    assert.ok(config.policies.some((p) => p.resource === '*' && p.effect === 'deny'));
    assert.ok(config.permissions.some((p) => p.action === 'webfetch' && p.effect === 'deny'));
    assert.ok(config.permissions.some((p) => p.action === 'websearch' && p.effect === 'deny'));
    assert.ok(LOCAL_OPENCODE_DENY_HOSTS.includes('models.opencode.ai'));
  });

  test('effort map and lever normalize/omit semantics', () => {
    assert.deepEqual(AGENT_EFFORTS, ['off', 'low', 'medium', 'high']);
    assert.equal(effortToReasoningBudget('off'), 0);
    assert.equal(effortToReasoningBudget('low'), 64);
    assert.equal(effortToReasoningBudget('medium'), 256);
    assert.equal(effortToReasoningBudget('high'), 1024);
    assert.equal(effortToReasoningBudget(null), null);
    assert.equal(normalizeEffort(undefined), null);
    assert.throws(() => normalizeEffort('extreme'), /off\|low\|medium\|high/);
    assert.equal(timeoutMsToSeconds(900000), 900);
    assert.equal(timeoutMsToSeconds(1001), 2);
    assert.equal(timeoutMsToSeconds(null), null);
    assert.throws(() => timeoutMsToSeconds(0), /positive/);

    assert.deepEqual(normalizeAgentLevers({}), {
      effort: null,
      generation: { temperature: null, max_output_tokens: null },
      timeout_ms: null,
    });
    assert.deepEqual(agentLeverEnv({}), {});
    assert.deepEqual(
      agentLeverEnv({
        timeout_ms: 900000,
        effort: 'medium',
        generation: { temperature: 0.6, max_output_tokens: 4096 },
      }),
      {
        AGENT_TIMEOUT_SECONDS: '900',
        AGENT_EFFORT: 'medium',
        AGENT_TEMPERATURE: '0.6',
        AGENT_MAX_OUTPUT_TOKENS: '4096',
      }
    );
    assert.deepEqual(EFFORT_REASONING_BUDGET.off, 0);
  });

  test('OpenCode config injects body levers only when set', () => {
    const withLevers = buildOpenCodeConfig({
      llmBaseUrl: 'http://172.28.0.1:8080/v1',
      modelId: 'demo',
      effort: 'low',
      temperature: 0.6,
      maxOutputTokens: 4096,
    });
    const model = withLevers.providers['local-llama'].models.demo;
    assert.equal(model.limit.output, 4096);
    assert.deepEqual(model.body, {
      reasoning_budget_tokens: 64,
      temperature: 0.6,
      max_tokens: 4096,
    });
    assert.equal(model.capabilities.temperature, true);

    const effortOnly = buildOpenCodeConfig({
      llmBaseUrl: 'http://172.28.0.1:8080/v1',
      modelId: 'demo',
      effort: 'off',
    });
    assert.deepEqual(effortOnly.providers['local-llama'].models.demo.body, {
      reasoning_budget_tokens: 0,
    });
    assert.equal(effortOnly.providers['local-llama'].models.demo.limit.output, 8192);
  });

  test('mergeProject keeps levers, merges generation, rejects bad effort', () => {
    const registry = { slug: 'demo', repo: 'org/demo', default_branch: 'main' };
    const merged = mergeProject(
      registry,
      {
        agent: {
          backend: 'cursor',
          model: 'auto',
          generation: { temperature: 0.2 },
        },
      },
      {
        agent: {
          effort: 'medium',
          timeout_ms: 60000,
          generation: { temperature: 0.6, max_output_tokens: 8192 },
        },
      }
    );
    assert.equal(merged.agent.effort, 'medium');
    assert.equal(merged.agent.timeout_ms, 60000);
    assert.deepEqual(merged.agent.generation, { temperature: 0.2, max_output_tokens: 8192 });

    const cleared = mergeProject(
      registry,
      { agent: { backend: 'cursor', model: 'auto', effort: null, generation: { temperature: null } } },
      { agent: { effort: 'high', generation: { temperature: 0.6, max_output_tokens: 1024 } } }
    );
    assert.equal(cleared.agent.effort, null);
    assert.deepEqual(cleared.agent.generation, { temperature: null, max_output_tokens: 1024 });
    assert.deepEqual(mergeGeneration({ temperature: 0.6 }, { max_output_tokens: 128 }), {
      temperature: 0.6,
      max_output_tokens: 128,
    });

    assert.throws(
      () =>
        mergeProject(registry, { agent: { backend: 'cursor', model: 'auto', effort: 'nope' } }, {}),
      /off\|low\|medium\|high/
    );

    const absent = mergeProject(registry, { agent: { backend: 'cursor', model: 'auto' } }, {});
    assert.equal(absent.agent.effort, null);
    assert.deepEqual(absent.agent.generation, { temperature: null, max_output_tokens: null });
  });

  test('writer CLI emits opencode.json from env', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tmt-opencode-'));
    const out = join(dir, 'opencode.json');
    const result = spawnSync(
      process.execPath,
      [join(process.cwd(), 'orchestrator/agent-backend.mjs'), 'write-opencode-config', out],
      {
        env: {
          ...process.env,
          LOCAL_LLM_BASE_URL: 'http://172.28.0.1:8080/v1',
          AGENT_MODEL: 'demo-model',
          GITHUB_TOOLSETS: 'repos',
          GITHUB_LOCKDOWN_MODE: '1',
        },
        encoding: 'utf8',
      }
    );
    assert.equal(result.status, 0, result.stderr);
    const written = JSON.parse(readFileSync(out, 'utf8'));
    assert.equal(written.model, 'local-llama/demo-model');
    assert.equal(Object.hasOwn(written.providers['local-llama'].models['demo-model'], 'body'), false);
    rmSync(dir, { recursive: true, force: true });
  });

  test('writer CLI injects lever env into model body', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tmt-opencode-levers-'));
    const out = join(dir, 'opencode.json');
    const result = spawnSync(
      process.execPath,
      [join(process.cwd(), 'orchestrator/agent-backend.mjs'), 'write-opencode-config', out],
      {
        env: {
          ...process.env,
          LOCAL_LLM_BASE_URL: 'http://172.28.0.1:8080/v1',
          AGENT_MODEL: 'demo-model',
          AGENT_EFFORT: 'medium',
          AGENT_TEMPERATURE: '0.6',
          AGENT_MAX_OUTPUT_TOKENS: '2048',
        },
        encoding: 'utf8',
      }
    );
    assert.equal(result.status, 0, result.stderr);
    const written = JSON.parse(readFileSync(out, 'utf8'));
    const model = written.providers['local-llama'].models['demo-model'];
    assert.deepEqual(model.body, {
      reasoning_budget_tokens: 256,
      temperature: 0.6,
      max_tokens: 2048,
    });
    assert.equal(model.limit.output, 2048);
    assert.deepEqual(agentLeversFromEnv({ AGENT_EFFORT: 'low', AGENT_TEMPERATURE: '0.2' }), {
      effort: 'low',
      temperature: 0.2,
      maxOutputTokens: null,
    });
    rmSync(dir, { recursive: true, force: true });
  });

  test('local runner secrets omit CURSOR_API_KEY and include offline env', () => {
    const grant = 'a'.repeat(64);
    const secrets = runnerSecrets({
      backend: 'local',
      localLlmBaseUrl: 'http://172.28.0.1:8080/v1',
      proxyUrl: `http://tmt:${grant}@172.28.0.2:3128`,
      noProxy: '172.28.0.1,registry.npmjs.org',
      offlineEnv: localOfflineEnv(),
    });
    assert.equal(secrets.AGENT_BACKEND, 'local');
    assert.equal(Object.hasOwn(secrets, 'CURSOR_API_KEY'), false);
    assert.equal(secrets.LOCAL_LLM_BASE_URL, 'http://172.28.0.1:8080/v1');
    assert.equal(secrets.OPENCODE_DISABLE_MODELS_FETCH, '1');
    assert.equal(secrets.OPENCODE_PURE, '1');
    assert.deepEqual(LOCAL_OPENCODE_ENV.OPENCODE_DISABLE_AUTOUPDATE, '1');

    const cursor = runnerSecrets({
      backend: 'cursor',
      cursorApiKey: 'cursor-test-key',
      proxyUrl: `http://tmt:${grant}@172.28.0.2:3128`,
      noProxy: 'registry.npmjs.org',
    });
    assert.equal(cursor.CURSOR_API_KEY, 'cursor-test-key');
    assert.equal(cursor.AGENT_BACKEND, 'cursor');
  });

  test('local-only egress drops Cursor hosts and allows LLM tcp before private reject', () => {
    const plain = allowlistHosts({ cursor: false });
    assert.ok(plain.includes('registry.npmjs.org'));
    assert.ok(!plain.includes('api2.cursor.sh'));
    assert.ok(!plain.includes('models.opencode.ai'));

    const noProxy = directNoProxy({
      cursor: false,
      llmHosts: ['172.28.0.1', 'host.docker.internal'],
    });
    assert.ok(noProxy.includes('172.28.0.1'));
    assert.ok(noProxy.includes('registry.npmjs.org'));
    assert.ok(!noProxy.includes('.cursor.sh'));

    const script = renderEgressScript({
      bridge: 'br-abcdef012345',
      gateway: '172.28.0.1',
      subnet: '172.28.0.0/16',
      allowedIps: ['104.16.0.1'],
      sidecarIp: '172.28.0.2',
      githubIps: ['140.82.112.0/20'],
      hostTcpAllow: [{ ip: '172.28.0.1', port: 8080 }],
    });
    const llmAt = script.indexOf('-p tcp -d 172.28.0.1 --dport 8080 -j RETURN');
    const gatewayRejectAt = script.indexOf('-d 172.28.0.1 -j REJECT');
    assert.ok(llmAt !== -1 && gatewayRejectAt !== -1 && llmAt < gatewayRejectAt);
  });
});
