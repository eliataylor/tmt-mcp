import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { describe } from 'node:test';
import { spawnSync } from 'node:child_process';

import {
  AGENT_BACKENDS,
  LOCAL_OPENCODE_DENY_HOSTS,
  LOCAL_OPENCODE_ENV,
  buildOpenCodeConfig,
  collectBackendRequirements,
  localOfflineEnv,
  normalizeBackend,
  parseLlmBaseUrl,
} from '../orchestrator/agent-backend.mjs';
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
    assert.deepEqual(config.mcp.servers.github.command, ['github-mcp-server', 'stdio']);
    assert.ok(config.policies.some((p) => p.resource === '*' && p.effect === 'deny'));
    assert.ok(config.permissions.some((p) => p.action === 'webfetch' && p.effect === 'deny'));
    assert.ok(config.permissions.some((p) => p.action === 'websearch' && p.effect === 'deny'));
    assert.ok(LOCAL_OPENCODE_DENY_HOSTS.includes('models.opencode.ai'));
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
