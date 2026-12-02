/**
 * Thin agent-backend seam: Cursor (default) vs local OpenCode → host llama-server.
 * Queue/SQLite stay backend-agnostic; the entrypoint and runner secrets own the switch.
 */

const IPV4 =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export const AGENT_BACKENDS = ['cursor', 'local'];

/** Cursor cloud hosts — included in egress only when at least one project uses cursor. */
export const CURSOR_EGRESS_HOSTS = [
  'cursor.com',
  'api.cursor.com',
  'api2.cursor.sh',
  'api2geo.cursor.sh',
  'api2direct.cursor.sh',
  'api3.cursor.sh',
  'agentn.global.api5.cursor.sh',
  'marketplace.cursorapi.com',
];

/**
 * Hosts local OpenCode must never reach. Egress is TCP :443 allow-only, so omitting these
 * from the allowlist is the deny. Listed here for docs and tests.
 */
export const LOCAL_OPENCODE_DENY_HOSTS = [
  'models.opencode.ai',
  'models.dev',
  'opencode.ai',
  'opncd.ai',
  'app.opencode.ai',
];

/** Offline-leaning env for OpenCode 2 local runs. Some flags may no-op; egress is the lock. */
export const LOCAL_OPENCODE_ENV = {
  OPENCODE_DISABLE_MODELS_FETCH: '1',
  OPENCODE_DISABLE_AUTOUPDATE: '1',
  OPENCODE_DISABLE_SHARE: '1',
  OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
  OPENCODE_PURE: '1',
  OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
};

export function normalizeBackend(value) {
  if (value === undefined || value === null || value === '') return 'cursor';
  if (typeof value !== 'string') throw new Error('agent.backend must be a string');
  const normalized = value.trim().toLowerCase();
  if (!AGENT_BACKENDS.includes(normalized)) {
    throw new Error(`agent.backend must be one of ${AGENT_BACKENDS.join('|')}, got "${value}"`);
  }
  return normalized;
}

/**
 * Parse project.agent.llm_base_url. Host may be an IPv4 or a name (e.g. host.docker.internal).
 * Port defaults to 80/443 from the URL scheme when omitted.
 */
export function parseLlmBaseUrl(url) {
  if (typeof url !== 'string' || !url.trim()) {
    throw new Error('agent.llm_base_url is required when agent.backend is local');
  }
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new Error(`agent.llm_base_url is not a valid URL: ${url}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`agent.llm_base_url must be http(s), got ${parsed.protocol}`);
  }
  const host = parsed.hostname;
  if (!host) throw new Error(`agent.llm_base_url has no host: ${url}`);
  const port =
    parsed.port !== ''
      ? Number(parsed.port)
      : parsed.protocol === 'https:'
        ? 443
        : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`agent.llm_base_url has an invalid port: ${url}`);
  }
  return {
    href: parsed.href.replace(/\/$/, ''),
    origin: parsed.origin,
    host,
    port,
    isIp: IPV4.test(host),
  };
}

/** Scan registered projects for backend / LLM endpoint requirements. */
export function collectBackendRequirements(projects) {
  const list = projects instanceof Map ? [...projects.values()] : [...(projects || [])];
  let needsCursor = false;
  let needsLocal = false;
  const llmEndpoints = [];
  const seen = new Set();

  for (const project of list) {
    const backend = normalizeBackend(project?.agent?.backend);
    if (backend === 'cursor') needsCursor = true;
    if (backend === 'local') {
      needsLocal = true;
      const endpoint = parseLlmBaseUrl(project.agent.llm_base_url);
      const key = `${endpoint.host}:${endpoint.port}`;
      if (!seen.has(key)) {
        seen.add(key);
        llmEndpoints.push(endpoint);
      }
      if (!project.agent?.model) {
        throw new Error(
          `project "${project.slug || '(unknown)'}" uses backend local but agent.model is missing`
        );
      }
    }
  }

  // Empty registry: keep Cursor secrets required so a fresh install still documents the default path.
  if (!needsCursor && !needsLocal) needsCursor = true;

  return { needsCursor, needsLocal, llmEndpoints };
}

export function localOfflineEnv() {
  return { ...LOCAL_OPENCODE_ENV };
}

/**
 * OpenCode 2 project/global config for a local llama-server provider + baked GitHub MCP.
 * Written into the runner home, never into the workspace clone.
 */
export function buildOpenCodeConfig({
  llmBaseUrl,
  modelId,
  githubEnv = {},
  posthog = null,
  providerId = 'local-llama',
  contextLimit = 65536,
  outputLimit = 8192,
} = {}) {
  if (!llmBaseUrl) throw new Error('llmBaseUrl is required');
  if (!modelId) throw new Error('modelId is required');

  const endpoint = typeof llmBaseUrl === 'string' ? parseLlmBaseUrl(llmBaseUrl) : llmBaseUrl;
  const environment = {};
  for (const [key, value] of Object.entries(githubEnv)) {
    if (value === undefined || value === null || value === '') continue;
    environment[key] = String(value);
  }

  const servers = {
    github: {
      type: 'local',
      command: ['github-mcp-server', 'stdio'],
      environment,
      // Prefer direct MCP tools over Code Mode wrappers for deterministic triage/execute prompts.
      codemode: false,
    },
  };

  if (posthog?.url) {
    servers.posthog = {
      type: 'remote',
      url: posthog.url,
      oauth: false,
      headers: posthog.headers || {},
      codemode: false,
    };
  }

  return {
    $schema: 'https://opencode.ai/config.json',
    update: 'disable',
    model: `${providerId}/${modelId}`,
    policies: [
      { action: 'provider.use', resource: '*', effect: 'deny' },
      { action: 'provider.use', resource: providerId, effect: 'allow' },
    ],
    permissions: [
      { action: 'webfetch', resource: '*', effect: 'deny' },
      { action: 'websearch', resource: '*', effect: 'deny' },
    ],
    providers: {
      [providerId]: {
        package: '@opencode/ai/providers/openai-compatible',
        name: 'local-llama',
        settings: {
          baseURL: endpoint.href.endsWith('/v1') ? endpoint.href : `${endpoint.origin}/v1`,
          apiKey: '{env:LLAMA_SERVER_API_KEY}',
          encoding: 'none',
        },
        models: {
          [modelId]: {
            name: modelId,
            limit: { context: contextLimit, output: outputLimit },
            capabilities: { tools: true },
          },
        },
      },
    },
    mcp: { servers },
  };
}

/**
 * Build GitHub MCP environment for OpenCode from the same knobs the Cursor entrypoint uses.
 * Dummy token + SSL_CERT_FILE keep the Go client talking through the cred proxy CA.
 */
export function openCodeGithubEnvFromProcess(env = process.env) {
  const out = {
    GITHUB_TOOLSETS: env.GITHUB_TOOLSETS || '',
    GITHUB_LOCKDOWN_MODE: env.GITHUB_LOCKDOWN_MODE || '1',
    GITHUB_PERSONAL_ACCESS_TOKEN: env.GITHUB_PERSONAL_ACCESS_TOKEN || 'tmt-dummy-github-token',
    SSL_CERT_FILE: env.NODE_EXTRA_CA_CERTS || env.SSL_CERT_FILE || '/etc/ssl/tmt/ca.crt',
  };
  if (env.GITHUB_READ_ONLY) out.GITHUB_READ_ONLY = env.GITHUB_READ_ONLY;
  return out;
}

export function openCodePosthogFromProcess(env = process.env) {
  if (!env.POSTHOG_MCP_API_KEY) return null;
  const readOnly = env.POSTHOG_MCP_READ_ONLY ?? 'true';
  let url = 'https://mcp.posthog.com/mcp';
  const query = [];
  if (/^(true|1|yes)$/i.test(String(readOnly))) query.push('readonly=true');
  if (env.POSTHOG_PROJECT_ID) query.push(`project_id=${env.POSTHOG_PROJECT_ID}`);
  if (query.length) url = `${url}?${query.join('&')}`;

  const headers = { Authorization: `Bearer ${env.POSTHOG_MCP_API_KEY}` };
  if (env.POSTHOG_ORGANIZATION_ID) headers['x-posthog-organization-id'] = env.POSTHOG_ORGANIZATION_ID;
  if (env.POSTHOG_PROJECT_ID) headers['x-posthog-project-id'] = env.POSTHOG_PROJECT_ID;
  if (/^(true|1|yes)$/i.test(String(readOnly))) headers['x-posthog-read-only'] = 'true';
  return { url, headers };
}

/** CLI: `node agent-backend.mjs write-opencode-config /path/to/opencode.json` */
async function main(argv) {
  const [cmd, outPath] = argv.slice(2);
  if (cmd !== 'write-opencode-config') {
    throw new Error('usage: agent-backend.mjs write-opencode-config <path>');
  }
  if (!outPath) throw new Error('write-opencode-config requires an output path');
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { dirname } = await import('node:path');
  const config = buildOpenCodeConfig({
    llmBaseUrl: process.env.LOCAL_LLM_BASE_URL,
    modelId: process.env.AGENT_MODEL,
    githubEnv: openCodeGithubEnvFromProcess(process.env),
    posthog: openCodePosthogFromProcess(process.env),
  });
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

const isDirect =
  process.argv[1] &&
  (process.argv[1].endsWith('agent-backend.mjs') || process.argv[1].endsWith('/agent-backend.mjs'));
if (isDirect) {
  main(process.argv).catch((err) => {
    console.error(`[agent-backend] ${err.message}`);
    process.exit(1);
  });
}
