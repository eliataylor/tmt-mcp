import { statSync } from 'node:fs';

import {
  allowlistHosts,
  parseRunnerNetwork,
  partitionAllowlist,
  renderEgressScript,
  fetchGithubMeta,
  githubSidecarDestinations,
  GITHUB_SIDECAR_FALLBACK,
  resolveAllowlist,
  resolveHostTcpAllow,
  RUNNER_SUBNET,
  runnerNetworkAction,
  runnerNetworkCreateArgs,
} from './egress.mjs';
import { run, succeeds } from './exec.mjs';

/**
 * The runner container.
 *
 * Everything about this invocation is chosen so the container can see this one task and nothing
 * else: an isolated network with no route to the queue, an explicit mount allowlist, no Docker or
 * Herdr socket, a read-only root, and secrets delivered as a mounted file rather than as
 * environment variables that `docker inspect` would echo back.
 */

/** Docker names allow [a-zA-Z0-9][a-zA-Z0-9_.-]*, so anything else in a slug has to go. */
export function containerNameFor({ slug, issueNumber, taskId }) {
  const safeSlug = String(slug).replace(/[^a-zA-Z0-9_.-]/g, '-');
  return `tmt-agent-${safeSlug}-${issueNumber}-${String(taskId).slice(0, 8)}`;
}

export function homeVolumeFor({ slug, issueNumber }) {
  return `tmt-agent-home-${String(slug).replace(/[^a-zA-Z0-9_.-]/g, '-')}-${issueNumber}`;
}

export function modulesVolumeFor({ slug }) {
  return `tmt-agent-modules-${String(slug).replace(/[^a-zA-Z0-9_.-]/g, '-')}`;
}

/**
 * Shared per project, not per issue: the npm cache is content-addressed, so every task on a project
 * reuses the same tarballs. Kept off the per-issue home volume so closing an issue does not throw
 * the download cache away with it.
 */
export function npmCacheVolumeFor({ slug }) {
  return `tmt-agent-npm-${String(slug).replace(/[^a-zA-Z0-9_.-]/g, '-')}`;
}

/** Agent uid in the runner image; matches docker/agent-runner.Dockerfile. */
export const AGENT_CONTAINER_USER = '1001:1001';

/**
 * Ephemeral node_modules (default on macOS). Avoids root-owned named-volume debris and slow bind
 * mounts; npm ci runs each task but always as uid 1001.
 *
 * `exec` is not redundant: docker adds noexec to every --tmpfs unless it is named explicitly, and
 * installers run their own binaries (esbuild's install.js shells out to node_modules/.bin/esbuild).
 * Also note tmpfs pages count against --memory, so size stays well under RUNNER_MEMORY.
 */
export const MODULES_TMPFS_SPEC =
  '/workspace/node_modules:rw,exec,nosuid,size=2048m,uid=1001,gid=1001,mode=0755';

/**
 * The complete set of paths a runner may see. Anything not on this list is a bug, and the unit
 * tests assert the produced mount list matches it exactly.
 */
export function expectedMountTargets() {
  return [
    '/workspace',
    '/task',
    '/out',
    '/run/secrets/env',
    '/etc/ssl/tmt/ca.crt',
    '/home/agent',
    '/home/agent/.npm',
    '/workspace/node_modules',
  ];
}

function hostOwner(path) {
  const { uid, gid } = statSync(path);
  return `${uid}:${gid}`;
}

/**
 * Build the `docker run` argv.
 *
 * Pure: no filesystem or process access beyond an optional stat for --user, so tests can assert on
 * the result. Returns argv without the leading 'docker'.
 */
export function buildRunArgs({
  image,
  network,
  containerName,
  clonePath,
  taskDir,
  outDir,
  secretsFile,
  homeVolume,
  npmCacheVolume,
  modulesVolume,
  modulesTmpfs = false,
  env = {},
  labels = {},
  memory = '4g',
  cpus = '2',
  pidsLimit = 512,
  nofile = 4096,
  stopTimeout = 30,
  noExecTmp = false,
  matchHostUid = false,
  detach = true,
  gatewayIp = null,
  caCert = null,
  /** When true, map host.docker.internal to the Docker host gateway (local LLM path). */
  allowHostGateway = false,
}) {
  const args = ['run'];

  if (detach) args.push('--detach');
  args.push('--name', containerName);

  // Isolated bridge: a user-defined network only connects containers attached to it, so this
  // cannot reach the queue, cloudflared, or another runner. Outbound traffic is filtered by the
  // egress chain installed on this network; NAT alone is not the allowlist.
  args.push('--network', network);

  // Docker Desktop injects these names to reach the host. Blackholing them removes the easy path
  // for Cursor-only fleets. Local LLM runs need the real host gateway so llama-server is reachable;
  // egress still pins the allow to the configured llm_base_url IP:port only.
  if (allowHostGateway) {
    args.push('--add-host', 'host.docker.internal:host-gateway');
    args.push('--add-host', 'gateway.docker.internal:host-gateway');
    if (gatewayIp) args.push('--add-host', `tmt-gateway:${gatewayIp}`);
  } else {
    args.push('--add-host', 'host.docker.internal:127.0.0.1');
    args.push('--add-host', 'gateway.docker.internal:127.0.0.1');
    if (gatewayIp) args.push('--add-host', 'tmt-gateway:127.0.0.1');
  }

  args.push('--cap-drop', 'ALL');
  // gosu in the entrypoint needs these after cap-drop; without them the container exits before
  // run.log or result.json are written (Docker Desktop shows "operation not permitted").
  args.push('--cap-add', 'SETUID');
  args.push('--cap-add', 'SETGID');
  args.push('--security-opt', 'no-new-privileges');
  args.push('--read-only');
  args.push('--tmpfs', `/tmp:rw,nosuid,size=512m${noExecTmp ? ',noexec' : ''}`);
  args.push('--pids-limit', String(pidsLimit));
  args.push('--memory', memory);
  // Equal to --memory so the container cannot escape its limit into swap.
  args.push('--memory-swap', memory);
  args.push('--cpus', String(cpus));
  args.push('--ulimit', `nofile=${nofile}`);
  // Gives the entrypoint's SIGTERM trap time to write result.json before SIGKILL.
  args.push('--stop-timeout', String(stopTimeout));

  if (matchHostUid) {
    // Off by default: Docker Desktop remaps bind-mount ownership already, and forcing an arbitrary
    // uid breaks the named volumes the image seeds. Useful on a Linux host.
    args.push('--user', hostOwner(clonePath));
  }

  args.push('--volume', `${clonePath}:/workspace`);
  args.push('--volume', `${taskDir}:/task:ro`);
  args.push('--volume', `${outDir}:/out`);
  args.push('--volume', `${secretsFile}:/run/secrets/env:ro`);
  if (!caCert) throw new Error('runner requires the credential proxy CA certificate');
  args.push('--volume', `${caCert}:/etc/ssl/tmt/ca.crt:ro`);
  args.push('--volume', `${homeVolume}:/home/agent`);
  // Nested inside the home volume on purpose; the inner mount wins for that subtree.
  args.push('--volume', `${npmCacheVolume}:/home/agent/.npm`);
  if (modulesTmpfs) {
    args.push('--tmpfs', MODULES_TMPFS_SPEC);
    if (!matchHostUid) args.push('--user', AGENT_CONTAINER_USER);
  } else {
    // Named volume: cache deps across tasks on Linux; entrypoint chowns the tree before npm ci.
    args.push('--volume', `${modulesVolume}:/workspace/node_modules`);
  }

  args.push('--workdir', '/workspace');

  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value === null || value === '') continue;
    args.push('--env', `${key}=${value}`);
  }

  args.push('--label', 'tmt-agent=1');
  for (const [key, value] of Object.entries(labels)) {
    if (value === undefined || value === null || value === '') continue;
    args.push('--label', `tmt-agent.${key}=${value}`);
  }

  args.push(image);
  return args;
}

/** Extracts the `-v host:target[:mode]` targets, for assertions and logging. */
export function mountTargetsFrom(args) {
  const targets = [];
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === '--volume') {
      const parts = args[i + 1].split(':');
      targets.push(parts[1]);
      continue;
    }
    if (args[i] === '--tmpfs') {
      const mountPath = args[i + 1].split(':')[0];
      if (mountPath === '/workspace/node_modules') targets.push(mountPath);
    }
  }
  return targets;
}

export function createDocker({ logger = console, dryRun = false } = {}) {
  return {
    async available() {
      return succeeds('docker', ['info']);
    },

    async imageExists(image) {
      return succeeds('docker', ['image', 'inspect', image]);
    },

    async networkExists(network) {
      return succeeds('docker', ['network', 'inspect', network]);
    },

    async ensureNetwork(network) {
      if (dryRun) {
        logger.log(`[DryRun] runner network ${network} (${RUNNER_SUBNET})`);
        return false;
      }
      const inspected = await run('docker', ['network', 'inspect', network], { allowFailure: true });
      const current = inspected.code === 0 ? JSON.parse(inspected.stdout) : null;
      const action = runnerNetworkAction(current);
      if (action === 'keep') return false;
      if (action === 'busy') {
        throw new Error(
          `Runner network ${network} has no user-configured subnet ${RUNNER_SUBNET}, and a container is still attached. ` +
            `Stop it, then remove the network (docker network rm ${network}) so the credential proxy can take a fixed address.`
        );
      }
      if (action === 'recreate') {
        logger.log(
          `[Docker] recreating ${network} with subnet ${RUNNER_SUBNET} so the credential proxy can take a fixed address`
        );
        await run('docker', ['network', 'rm', network]);
      } else {
        logger.log(`[Docker] creating isolated runner network ${network} (${RUNNER_SUBNET})`);
      }
      await run('docker', runnerNetworkCreateArgs(network));
      return true;
    },

    /**
     * Default-deny for the runner bridge, applied in the Docker VM's filter table.
     * Returns the gateway address so callers can blackhole its name on each container.
     */
    async ensureEgress({
      network,
      image,
      posthog = false,
      extraHosts = [],
      cursor = true,
      npm = true,
      llmEndpoints = [],
      resolve4,
      sidecarIp = null,
      hostTcpAllow = null,
    } = {}) {
      const hosts = allowlistHosts({ posthog, extra: extraHosts, cursor, npm });
      if (dryRun) {
        logger.log(`[DryRun] egress policy for ${network} (${hosts.length} hosts)`);
        return { gateway: null, allowedIps: [], sidecarIp, hostTcpAllow: hostTcpAllow || [] };
      }
      if (!sidecarIp) {
        throw new Error('runner egress requires the credential proxy address');
      }

      const { stdout } = await run('docker', ['network', 'inspect', network]);
      const parsed = parseRunnerNetwork(JSON.parse(stdout));
      const { github, direct } = partitionAllowlist(hosts);
      let githubIps;
      try {
        githubIps = githubSidecarDestinations(await fetchGithubMeta());
        if (!githubIps.length) throw new Error('GitHub meta had no usable ranges');
      } catch (err) {
        logger.warn(`[Egress] using built-in GitHub ranges (${err.message})`);
        githubIps = [...GITHUB_SIDECAR_FALLBACK];
      }
      // A GitHub name that falls outside the published ranges is still allowed from the sidecar only.
      for (const ip of await resolveAllowlist(github, { resolve4, logger, cursor })) {
        if (!githubIps.some((dest) => dest === ip)) githubIps.push(ip);
      }
      const allowedIps = await resolveAllowlist(direct, { resolve4, logger, cursor });
      const tcpAllow =
        hostTcpAllow ||
        (await resolveHostTcpAllow(llmEndpoints, {
          resolve4,
          logger,
          gateway: parsed.gateway,
        }));
      const script = renderEgressScript({
        ...parsed,
        allowedIps,
        githubIps,
        sidecarIp,
        hostTcpAllow: tcpAllow,
      });
      logger.log(
        `[Docker] egress on ${parsed.bridge}: GitHub ranges only from ${sidecarIp}, ` +
          `${allowedIps.length} direct address(es) on :443` +
          (tcpAllow.length ? `, ${tcpAllow.length} host tcp allow(s) for local LLM` : '')
      );
      try {
        await run('docker', [
          'run',
          '--rm',
          '--privileged',
          '--network',
          'host',
          '--entrypoint',
          'sh',
          image,
          '-c',
          script,
        ]);
      } catch (err) {
        throw new Error(
          `Could not install runner egress rules. Rebuild the runner image so it contains iptables ` +
            `(npm run runner:build). ${err.message}`
        );
      }
      return { gateway: parsed.gateway, allowedIps, hostTcpAllow: tcpAllow };
    },

    async start(args) {
      if (dryRun) {
        logger.log(`[DryRun] docker ${args.join(' ')}`);
        return 'dry-run-container-id';
      }
      const { stdout } = await run('docker', args);
      return stdout.trim();
    },

    /** Resolves with the container's exit code, or null if it vanished before it could be read. */
    async wait(containerName) {
      if (dryRun) return 0;
      const result = await run('docker', ['wait', containerName], { allowFailure: true });
      if (result.code !== 0) return null;
      const parsed = Number.parseInt(result.stdout.trim(), 10);
      return Number.isInteger(parsed) ? parsed : null;
    },

    async isRunning(containerName) {
      const result = await run(
        'docker',
        ['inspect', '-f', '{{.State.Running}}', containerName],
        { allowFailure: true }
      );
      return result.code === 0 && result.stdout.trim() === 'true';
    },

    async stop(containerName, { timeout = 30 } = {}) {
      if (dryRun) return true;
      return succeeds('docker', ['stop', '--timeout', String(timeout), containerName]);
    },

    async remove(containerName) {
      if (dryRun) return true;
      return succeeds('docker', ['rm', '--force', containerName]);
    },

    async removeVolume(name) {
      if (dryRun) return true;
      return succeeds('docker', ['volume', 'rm', name]);
    },

    async listAgentContainers() {
      const result = await run(
        'docker',
        ['ps', '--all', '--filter', 'label=tmt-agent=1', '--format', '{{.Names}}\t{{.Status}}'],
        { allowFailure: true }
      );
      if (result.code !== 0) return [];
      return result.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [name, status] = line.split('\t');
          return { name, status };
        });
    },
  };
}
