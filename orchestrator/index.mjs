import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createCoalescer, notifyAdmin } from '../src/notify.mjs';
import { ACTIONS } from '../src/triggers.mjs';
import { loadConfig } from './config.mjs';
import {
  drainSecurityEvents,
  ensureCredentialProxy,
  proxyUrl,
  registerGrant,
  revokeGrant,
  runnerSecrets,
} from './cred-proxy-host.mjs';
import { agentLeverEnv, collectBackendRequirements, localOfflineEnv } from './agent-backend.mjs';
import { directNoProxy, egressOptionsFrom } from './egress.mjs';
import { leakNeedles } from './leak.mjs';
import { refuseIfLeak } from './leak-alert.mjs';
import { githubMcpEnv } from './mcp.mjs';
import { createQueueClient } from './queue-client.mjs';
import { createStore } from './state.mjs';
import { createGithubClient } from './github.mjs';
import { createNeonClient } from './neon.mjs';
import { paneRunLogArgv, resolveHerdrSurface, workspaceLabelFor } from './herdr.mjs';
import { buildPrompt } from './prompt.mjs';
import {
  ARTIFACT_KINDS,
  artifactBranchLink,
  artifactKindForAction,
  artifactPermalink,
  CARD_KINDS,
  cardMarker,
  testStatusFromMarkdown,
  extractNeedsFromYou,
  extractSummary,
  isArtifactAction,
  isExecuteAction,
  isMentionHelpAction,
  isStageAction,
  isTestAction,
  isTriageAction,
  listWireframeAllowedPaths,
  listStageFolderInventory,
  listWireframePaths,
  MENTION_HELP_MARKER,
  renderArtifactCard,
  renderMentionHelpComment,
  resolvePlanRelativePath,
  resolveTestRelativePath,
  resolveWireframesDir,
} from './artifacts.mjs';
import { resolvePosthogRunnerEnv } from './posthog.mjs';
import {
  ARTIFACT_PATH_PREFIXES,
  awaitPreviews,
  hasProductChanges,
  renderPreviewComment,
  renderPreviewNote,
} from './preview.mjs';
import {
  projectHasStageDeploy,
  renderStageComment,
  runStagePipeline,
} from './stage.mjs';
import {
  buildRunArgs,
  containerNameFor,
  createDocker,
  homeVolumeFor,
  modulesVolumeFor,
  npmCacheVolumeFor,
} from './runner.mjs';
import {
  assertArtifactPathTracked,
  artifactFileExists,
  changedPathsFromBase,
  commitArtifactRevision,
  createStartCommit,
  ensureBranchPushed,
  ensureWorkdir,
  prepareClone,
  readHeadSha,
  readPushedSha,
  renderArtifactScaffold,
  resolveActionArtifactPath,
  restoreGitMetadata,
  setCommitIdentity,
  snapshotGitMetadata,
  writeArtifactScaffold,
} from './repo.mjs';
import {
  createTaskDir,
  readLogTail,
  readResult,
  sanitizeText,
  shredSecrets,
  writeEnvLocal,
  writeManifest,
  writePrompt,
  writeSecrets,
} from './taskdir.mjs';

const logger = console;

/**
 * Boot checks. Every one of these fails loudly with a specific message, because the alternative is
 * a daemon that polls happily and only breaks on the first real task.
 */
async function bootChecks(ctx) {
  const { config, queue, docker, herdrAvailable } = ctx;

  const backends = collectBackendRequirements(config.projects);
  const required = ['AGENT_POLL_SECRET', 'GITHUB_TOKEN'];
  if (backends.needsCursor) required.push('CURSOR_API_KEY');
  const missing = required.filter((name) => !config.secrets[name]);
  if (missing.length) {
    throw new Error(
      `Missing required secret(s): ${missing.join(', ')}. Set them in .env.orchestrator, or ` +
        'enable SECRETS_FROM_KEYCHAIN=true to read them from the macOS Keychain.'
    );
  }
  if (backends.needsLocal) {
    logger.log(
      `[Boot] local agent backend enabled for ${backends.llmEndpoints
        .map((e) => `${e.host}:${e.port}`)
        .join(', ')}`
    );
  }

  const needsNeon = [...config.projects.values()].some((p) => p.neon);
  if (needsNeon && !config.secrets.NEON_API_KEY) {
    const slugs = [...config.projects.values()].filter((p) => p.neon).map((p) => p.slug);
    throw new Error(
      `NEON_API_KEY is required because these projects declare a neon block: ${slugs.join(', ')}`
    );
  }

  if (!config.projects.size) {
    throw new Error(
      'No projects are registered. Copy config/projects.example.json to config/projects.json.'
    );
  }

  let health;
  try {
    health = await queue.health();
  } catch (err) {
    throw new Error(
      `Cannot reach the queue control listener at ${queue.describe()}: ${err.message}. ` +
        'Is the stack up (docker compose -f docker-compose.dev.yml up) and is the control port ' +
        'published to 127.0.0.1?'
    );
  }
  logger.log(
    `[Boot] queue ok at ${queue.describe()} (sqlite ${health.sqlite_version}, ${health.journal_mode})`
  );

  if (!(await docker.available())) {
    throw new Error('`docker info` failed. Is Docker Desktop running?');
  }

  if (!(await docker.imageExists(config.runner.image))) {
    throw new Error(
      `Runner image "${config.runner.image}" is not built. Run: ` +
        `docker build -f docker/agent-runner.Dockerfile -t ${config.runner.image} .`
    );
  }

  // Runners are started with `docker run`, not compose, so the isolated network may not exist yet.
  // The credential proxy joins that network before the egress rules, which name its address.
  await docker.ensureNetwork(config.runner.network);
  ctx.proxy = await ensureCredentialProxy({
    docker,
    image: config.runner.image,
    network: config.runner.network,
    token: config.secrets.GITHUB_TOKEN,
    workdir: config.paths.workdir,
    dryRun: config.dryRun,
    logger,
  });
  const egress = await docker.ensureEgress({
    ...egressOptionsFrom(config),
    sidecarIp: ctx.proxy.sidecarIp,
  });
  ctx.gatewayIp = egress.gateway;

  logger.log(
    `[Boot] herdr ${herdrAvailable ? 'available' : 'unavailable (containers will run detached)'}`
  );
  logger.log(`[Boot] projects: ${config.slugs().join(', ')}`);
  logger.log(`[Boot] workdir: ${config.paths.workdir}`);
  logger.log(
    `[Boot] node_modules: ${config.runner.modulesTmpfs ? 'tmpfs (per task)' : 'named Docker volume'}`
  );
}

function issueEnvValues({ context, branch, prNumber, neonInfo }) {
  return {
    DATABASE_URL: neonInfo?.databaseUrl || null,
    DATABASE_URL_UNPOOLED: neonInfo?.databaseUrlUnpooled || null,
    GITHUB_ISSUE_NUMBER: String(context.issue.number),
    GITHUB_ISSUE_URL: context.issue.url,
    AGENT_BRANCH: branch,
    ...(prNumber ? { AGENT_PR_NUMBER: String(prNumber) } : {}),
  };
}

/**
 * Run one task end to end.
 *
 * Ordered so anything that can fail cheaply fails before anything expensive is provisioned, and so
 * a failure before the PR exists leaves no Neon branch that no PR-close event will ever collect.
 */
async function handleTask(ctx, task) {
  const { config, queue, store, docker, herdr, herdrAvailable } = ctx;
  const slug = task.project_slug;
  const issueNumber = task.github_issue_number;
  const context = task.context;
  const label = `${slug} #${issueNumber}`;

  const project = config.project(slug);
  if (!project) {
    await queue.fail(
      task.id,
      `Project "${slug}" is in the queue registry but has no orchestrator config entry.`,
      { tokenUsage: null }
    );
    return;
  }

  const prior = store.get(slug, issueNumber) || {};
  const containerName = containerNameFor({ slug, issueNumber, taskId: task.id });

  // Mention with no Action token and no control labels: sticky help only, no clone/runner.
  if (isMentionHelpAction(task.action)) {
    const [owner, repoName] = project.repo.split('/');
    const gh = createGithubClient({ token: config.secrets.GITHUB_TOKEN, logger });
    const body = renderMentionHelpComment({ project });
    await gh.upsertIssueComment({
      owner,
      repo: repoName,
      issueNumber,
      marker: MENTION_HELP_MARKER,
      body,
    });
    await queue.complete(task.id, { tokenUsage: null });
    logger.log(`[Task] ${label} mention_help — posted usage sticky`);
    return;
  }

  // Host-only: merge task branch into default_branch, sync local_path, run stage_deploy.
  if (isStageAction(task.action)) {
    await handleStageTask(ctx, task, project, label);
    return;
  }

  // Triage only reads the tree and writes labels and one comment, so it skips everything that
  // exists to support code: no task branch, no start commit, no PR, no database branch, no
  // .env.local. An issue that later gets a stage file or execute still gets all of that then.
  const triage = isTriageAction(task.action);
  const stageArtifact = isArtifactAction(task.action);
  const testing = isTestAction(task.action);
  const executing = isExecuteAction(task.action);
  const artifactKind = artifactKindForAction(task.action);
  const planPath = triage ? null : resolvePlanRelativePath(project, issueNumber);
  const testPath = triage ? null : resolveTestRelativePath(project, issueNumber);
  const artifactPath = triage ? null : resolveActionArtifactPath(project, issueNumber, task.action);

  // A reaction on the command marks the pickup, without a comment that would notify the thread.
  const [startOwner, startRepo] = project.repo.split('/');
  await reactToTrigger(ctx, {
    task,
    owner: startOwner,
    repo: startRepo,
    issueNumber,
    label,
    content: 'eyes',
  });

  const paths = createTaskDir({
    tasksDir: config.paths.tasks,
    slug,
    issueNumber,
    taskId: task.id,
  });

  let neonInfo = null;
  let neonCreatedHere = false;
  let prNumber = prior.pr_number || null;
  let workspaceId = null;
  let clonePath = null;
  let gitMetaDir = null;
  let succeeded = false;
  let result = null;
  let releaseGrant = async () => {};
  const canary = `tmt-canary-${randomBytes(16).toString('hex')}`;
  let needles = leakNeedles({ secrets: config.secrets, canary });

  const stopHeartbeat = startHeartbeat(ctx, task, containerName, label);

  try {
    writeManifest(paths, context);

    const clone = await prepareClone({
      mirrorsDir: config.paths.mirrors,
      clonesDir: config.paths.clones,
      slug,
      fetchUrl: project.fetch_url,
      pushUrl: project.push_url,
      localPath: project.local_path,
      issueNumber,
      taskId: task.id,
      defaultBranch: project.default_branch,
      readOnly: triage,
      logger,
    });
    clonePath = clone.clonePath;

    const [owner, repoName] = project.repo.split('/');
    const gh = createGithubClient({ token: config.secrets.GITHUB_TOKEN, logger });
    let pr = null;
    let headBefore = null;
    let planExists = false;
    let testExists = false;
    let artifactExists = false;

    if (!triage) {
      if (testing && !clone.resume) {
        const body =
          `Cannot run \`${project.test_label || 'agent:test'}\` yet — there is no task branch/PR for #${issueNumber}. ` +
          `Run \`${project.execute_label || 'agent:execute'}\` (or a stage label) first so Instructions exist.`;
        await refuseIfLeak(body, needles, { label, issueNumber });
        await gh.commentOnIssue({ owner, repo: repoName, issueNumber, body });
        await queue.fail(task.id, 'test mode requires an existing task branch', { tokenUsage: null });
        await reactToTrigger(ctx, { task, owner, repo: repoName, issueNumber, label, content: '-1' });
        return;
      }

      // The fallback address is deliberately undeliverable, but Vercel rejects a deployment whose
      // commit author it cannot resolve to an account. Any project with preview deploys must set
      // GIT_AUTHOR_EMAIL to a real address verified on the agent's GitHub account.
      await setCommitIdentity({
        clonePath,
        name: process.env.GIT_AUTHOR_NAME || 'tmt agent',
        email: process.env.GIT_AUTHOR_EMAIL || 'agent@tmt.local',
      });

      const startKind = artifactKind || ARTIFACT_KINDS.PLAN;
      const startPath = artifactPath || planPath;
      const scaffold = renderArtifactScaffold(startKind, {
        issue: issueNumber,
        issue_title: context.issue.title,
        issue_url: context.issue.url,
        task_id: task.id,
        created_at: new Date().toISOString(),
      });

      // The branch's first commit adds a stage scaffold. It is also what makes a draft PR legal.
      if (!clone.resume) {
        await createStartCommit({
          clonePath,
          issueNumber,
          branch: clone.branch,
          planPath: startPath,
          artifactPath: startPath,
          scaffold,
          githubToken: config.secrets.GITHUB_TOKEN,
          logger,
        });
      } else if (stageArtifact && artifactPath && !artifactFileExists({ clonePath, artifactPath })) {
        writeArtifactScaffold({ clonePath, artifactPath, content: scaffold });
        await assertArtifactPathTracked(clonePath, artifactPath);
      } else if (executing && testPath && !artifactFileExists({ clonePath, artifactPath: testPath })) {
        const testScaffold = renderArtifactScaffold(ARTIFACT_KINDS.TEST, {
          issue: issueNumber,
          issue_title: context.issue.title,
          issue_url: context.issue.url,
          task_id: task.id,
          created_at: new Date().toISOString(),
        });
        writeArtifactScaffold({ clonePath, artifactPath: testPath, content: testScaffold });
        await assertArtifactPathTracked(clonePath, testPath);
      }

      if (artifactKind === ARTIFACT_KINDS.UX) {
        const wireDir = resolveWireframesDir(project, issueNumber);
        mkdirSync(join(clonePath, wireDir), { recursive: true });
        const keep = join(clonePath, wireDir, '.gitkeep');
        try {
          writeFileSync(keep, '', { flag: 'wx' });
        } catch {
          // already present
        }
      }

      planExists = artifactFileExists({ clonePath, artifactPath: planPath });
      testExists = artifactFileExists({ clonePath, artifactPath: testPath });
      artifactExists = artifactPath
        ? artifactFileExists({ clonePath, artifactPath })
        : false;
      headBefore = await readHeadSha(clonePath);

      const primaryLink = artifactBranchLink({
        owner,
        repo: repoName,
        branch: clone.branch,
        path: planPath,
      });
      const ensured = await gh.ensurePullRequest({
        owner,
        repo: repoName,
        branch: clone.branch,
        base: clone.defaultBranch,
        title: `${context.issue.title} (#${issueNumber})`,
        body:
          `Automated work for #${issueNumber}.\n\n` +
          `Stage artifacts live under [\`.agent/plans/${issueNumber}/\`](${primaryLink.replace(/PLAN\.md$/, '')}). ` +
          `PLAN.md is the System Design source of truth for execute.\n\n` +
          `Branch \`${clone.branch}\`, driven by the local agent orchestrator.` +
          (project.neon
            ? '\nClosing this PR also releases the ephemeral database branch.'
            : ''),
      });
      pr = ensured.pr;
      prNumber = pr.number;
      store.merge(slug, issueNumber, { pr_number: prNumber, pr_url: pr.html_url });

      // The start of a run is a reaction on the command (see reactToTrigger), not a comment. The PR
      // body already links the stage folder for a new PR.

      if (project.neon) {
        const neon = createNeonClient({ apiKey: config.secrets.NEON_API_KEY, logger });
        neonInfo = await neon.ensureBranch({
          projectId: project.neon.project_id,
          parentBranch: project.neon.parent_branch,
          issueNumber,
          initSource: project.neon.init_source,
        });
        neonCreatedHere = neonInfo.created;
        store.merge(slug, issueNumber, { neon_branch_id: neonInfo.branchId });
      }

      // Refuses unless git already ignores .env.local, so the agent cannot commit a live database
      // URL.
      await writeEnvLocal({
        clonePath,
        template: project.env_template,
        values: issueEnvValues({ context, branch: clone.branch, prNumber, neonInfo }),
      });
    }

    const allowlistedCommands = flattenTestCommands(project.test_commands);
    const stageInventory = triage
      ? null
      : listStageFolderInventory({ clonePath, project, issueNumber });

    writePrompt(
      paths,
      buildPrompt({
        context,
        branch: clone.branch,
        prNumber,
        prUrl: pr?.html_url || null,
        action: task.action,
        taskId: task.id,
        neon: neonInfo,
        planPath,
        planExists,
        artifactPath,
        artifactExists,
        testPath,
        testExists,
        allowlistedCommands,
        canary,
        stageInventory,
      })
    );

    // Runner credentials only. The GitHub token stays in the credential proxy; this file gets a
    // per-task grant in the proxy URL, which is useless off the runner network. writeSecrets
    // hard-fails on the Neon key and the queue token. PostHog is optional (see posthog.mjs).
    needles = leakNeedles({
      secrets: config.secrets,
      canary,
      databaseUrls: {
        DATABASE_URL: neonInfo?.databaseUrl || null,
        DATABASE_URL_UNPOOLED: neonInfo?.databaseUrlUnpooled || null,
      },
    });

    const grant = randomBytes(32).toString('hex');
    const egressOpts = egressOptionsFrom(config);
    if (ctx.proxy?.adminSecret) {
      if (!ctx.proxy.sidecarIp) throw new Error('credential proxy has no address');
      await registerGrant({
        adminPort: ctx.proxy.adminPort,
        adminSecret: ctx.proxy.adminSecret,
        grant,
        owner,
        repo: repoName,
        needles,
      });
      releaseGrant = () =>
        revokeGrant({
          adminPort: ctx.proxy.adminPort,
          adminSecret: ctx.proxy.adminSecret,
          grant,
        }).catch((err) => {
          logger.warn(`[Task] ${label} could not revoke the proxy grant: ${err.message}`);
        });
    }
    const agentBackend = project.agent.backend || 'cursor';
    const llmHosts = (egressOpts.llmEndpoints || []).flatMap((endpoint) => {
      const hosts = [endpoint.host];
      if (endpoint.host !== 'host.docker.internal') hosts.push('host.docker.internal');
      return hosts;
    });
    writeSecrets(
      paths,
      runnerSecrets({
        backend: agentBackend,
        cursorApiKey: config.secrets.CURSOR_API_KEY,
        proxyUrl: proxyUrl({
          host: ctx.proxy?.sidecarIp || '127.0.0.1',
          port: ctx.proxy?.proxyPort,
          grant,
        }),
        noProxy: directNoProxy({
          posthog: egressOpts.posthog,
          extra: egressOpts.extraHosts,
          cursor: egressOpts.cursor,
          npm: egressOpts.npm,
          llmHosts,
        }),
        posthogEnv: resolvePosthogRunnerEnv({ project, secrets: config.secrets }),
        localLlmBaseUrl: project.agent.llm_base_url,
        llamaServerApiKey: config.secrets.LLAMA_SERVER_API_KEY,
        offlineEnv: agentBackend === 'local' ? localOfflineEnv() : {},
      })
    );

    const runArgs = buildRunArgs({
      image: config.runner.image,
      network: config.runner.network,
      containerName,
      clonePath,
      taskDir: paths.dir,
      outDir: paths.outDir,
      secretsFile: paths.secretsEnv,
      homeVolume: homeVolumeFor({ slug, issueNumber }),
      npmCacheVolume: npmCacheVolumeFor({ slug }),
      modulesVolume: modulesVolumeFor({ slug }),
      modulesTmpfs: config.runner.modulesTmpfs,
      memory: config.runner.memory,
      cpus: config.runner.cpus,
      pidsLimit: config.runner.pidsLimit,
      noExecTmp: config.runner.noExecTmp,
      env: {
        TASK_ID: task.id,
        AGENT_BACKEND: agentBackend,
        AGENT_MODEL: project.agent.model,
        SETUP_CMD: project.agent.setup_cmd,
        CHAT_ID: prior.chat_id,
        GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'tmt agent',
        GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'agent@tmt.local',
        ...agentLeverEnv(project.agent),
        ...githubMcpEnv(task.action),
      },
      gatewayIp: ctx.gatewayIp,
      caCert: ctx.proxy?.caCert,
      allowHostGateway: agentBackend === 'local',
      labels: { project: slug, issue: String(issueNumber), 'task-id': task.id },
      // Always detached: herdr pane run only submits Enter in the pane and returns immediately.
      detach: true,
    });

    if (herdrAvailable) {
      const ws = await herdr.createWorkspace({
        cwd: clonePath,
        label: workspaceLabelFor({ slug, issueNumber, title: context.issue.title }),
      });
      workspaceId = ws.workspaceId;
      store.merge(slug, issueNumber, { herdr_workspace_id: workspaceId });
      // Touch before the pane tails so Herdr/nvm startup cannot miss a short-lived container.
      writeFileSync(paths.runLog, '', { flag: 'a' });
      await herdr.runInPane({
        paneId: ws.paneId,
        argv: paneRunLogArgv(paths.runLog),
      });
    }
    gitMetaDir = join(paths.dir, 'git-meta');
    snapshotGitMetadata(clonePath, gitMetaDir);

    await docker.start(runArgs);

    logger.log(`[Task] ${label} running as ${containerName}`);

    const exitCode = await waitForContainer(ctx, containerName, label);
    // Before any host git: the container can rewrite .git/config and hooks, and those run as us.
    restoreGitMetadata(clonePath, gitMetaDir);
    result = readResult(paths);

    succeeded = result.valid ? result.exitCode === 0 : exitCode === 0;

    if (result.chatId && result.chatId !== prior.chat_id) {
      store.merge(slug, issueNumber, { chat_id: result.chatId });
    }
    store.merge(slug, issueNumber, {
      clone_path: clonePath,
      last_task_id: task.id,
      last_exit_code: result.valid ? result.exitCode : exitCode,
    });

    // Execute is told to push, but a container push can fail and the clone is deleted afterwards.
    // Push whatever the agent committed so the work, the PR, and any Vercel build all see it.
    let pushNote = null;
    if (succeeded && executing) {
      try {
        const pushed = await ensureBranchPushed({
          clonePath,
          branch: clone.branch,
          githubToken: config.secrets.GITHUB_TOKEN,
          logger,
        });
        if (pushed.reason) {
          pushNote = pushed.reason;
          logger.warn(`[Task] ${label} agent commits are not on origin: ${pushed.reason}`);
        }
      } catch (err) {
        pushNote = err.message;
        logger.warn(`[Task] ${label} could not push the agent's commits: ${err.message}`);
      }
    }

    let publishFailure = null;
    if (succeeded && (stageArtifact || testing)) {
      try {
        await publishArtifactRevision({
          gh,
          owner,
          repo: repoName,
          issueNumber,
          clonePath,
          artifactPath: artifactPath || testPath,
          kind: artifactKind || ARTIFACT_KINDS.TEST,
          branch: clone.branch,
          headBefore,
          taskId: task.id,
          githubToken: config.secrets.GITHUB_TOKEN,
          label,
          needles,
          prNumber,
          prUrl: pr?.html_url || null,
          project,
        });
      } catch (err) {
        publishFailure = `artifact revision could not be published: ${err.message}`;
        logger.error(`[Task] ${label} ${publishFailure}`);
        succeeded = false;
      }
    } else if (succeeded && executing && testPath) {
      try {
        await publishArtifactRevision({
          gh,
          owner,
          repo: repoName,
          issueNumber,
          clonePath,
          artifactPath: testPath,
          kind: ARTIFACT_KINDS.TEST,
          // Instructions get their own card so the later test run's Results cannot overwrite them.
          cardKind: CARD_KINDS.INSTRUCTIONS,
          branch: clone.branch,
          headBefore: null,
          taskId: task.id,
          githubToken: config.secrets.GITHUB_TOKEN,
          label,
          needles,
          prNumber,
          prUrl: pr?.html_url || null,
          // Agent owns product commits; only stage TEST.md and leave the rest of the tree alone.
          revertOthers: false,
        });
      } catch (err) {
        logger.warn(`[Task] ${label} could not publish TEST.md card: ${err.message}`);
      }
    }

    // A run whose commits never reached GitHub did not finish cleanly, whatever the agent exited with.
    const ok = !publishFailure && succeeded && !pushNote;
    if (executing || testing) {
      await reportCommitStatus(ctx, {
        action: task.action,
        owner,
        repo: repoName,
        clonePath,
        testPath,
        ok,
        label,
      });
    }
    await reactToTrigger(ctx, {
      task,
      owner,
      repo: repoName,
      issueNumber,
      label,
      content: ok ? 'rocket' : '-1',
    });

    if (publishFailure) {
      await queue.fail(task.id, sanitizeText(publishFailure, 2000), {
        tokenUsage: result?.tokenUsage ?? null,
      });
    } else if (succeeded) {
      // Before completing, so the lease and its heartbeat still cover the wait on the build.
      await commentPreviewUrl(ctx, {
        gh,
        owner,
        repo: repoName,
        issueNumber,
        branch: clone.branch,
        defaultBranch: clone.defaultBranch,
        clonePath,
        action: task.action,
        label,
        needles,
        prUrl: pr?.html_url || null,
        pushNote,
        artifactPrefixes: [...ARTIFACT_PATH_PREFIXES, `${project.plan_folder || '.agent/plans'}/`],
      });
      await queue.complete(task.id, { tokenUsage: result?.tokenUsage ?? null });
      logger.log(`[Task] ${label} completed`);
    } else {
      await queue.fail(task.id, describeFailure({ result, exitCode, paths }), {
        tokenUsage: result?.tokenUsage ?? null,
      });
      logger.warn(`[Task] ${label} failed`);
    }
  } catch (err) {
    // Any stage throwing lands here, including the .env.local guard and the secrets assertion.
    logger.error(`[Task] ${label} error: ${err.message}`);
    await queue.fail(task.id, sanitizeText(`orchestrator error: ${err.message}`, 2000), {
      tokenUsage: result?.tokenUsage ?? null,
    });
    const [failedOwner, failedRepo] = project.repo.split('/');
    await reactToTrigger(ctx, {
      task,
      owner: failedOwner,
      repo: failedRepo,
      issueNumber,
      label,
      content: '-1',
    });

    // A Neon branch created during a run that never reached a PR has nothing to clean it up later,
    // so it gets removed here rather than left orphaned.
    if (neonCreatedHere && !prNumber && project.neon) {
      try {
        const neon = createNeonClient({ apiKey: config.secrets.NEON_API_KEY, logger });
        await neon.deleteBranch({
          projectId: project.neon.project_id,
          branchId: neonInfo?.branchId,
        });
      } catch (cleanupErr) {
        logger.warn(`[Task] ${label} could not delete orphan Neon branch: ${cleanupErr.message}`);
      }
    }
  } finally {
    await releaseGrant();
    stopHeartbeat();
    // The secrets file is shredded on every exit path, successful or not.
    shredSecrets(paths);
    await cleanupArtifacts(ctx, {
      label,
      containerName,
      clonePath,
      workspaceId,
      taskDir: paths.dir,
      succeeded,
    });
  }
}

function flattenTestCommands(testCommands) {
  if (!testCommands || typeof testCommands !== 'object') return [];
  const out = [];
  for (const key of ['unit', 'e2e', 'both']) {
    const list = testCommands[key];
    if (Array.isArray(list)) out.push(...list.filter((c) => typeof c === 'string' && c.trim()));
  }
  return [...new Set(out)];
}

/**
 * Commit the agent's stage-file edit and upsert the sticky issue card (collapsed full body).
 */
async function publishArtifactRevision({
  gh,
  owner,
  repo,
  issueNumber,
  clonePath,
  artifactPath,
  kind,
  branch,
  headBefore,
  taskId,
  label,
  needles,
  githubToken = null,
  prNumber = null,
  prUrl = null,
  revertOthers = true,
  project = null,
  cardKind = null,
}) {
  let fileText = null;
  try {
    fileText = readFileSync(join(clonePath, artifactPath), 'utf8');
  } catch {
    fileText = null;
  }
  if (fileText !== null) await refuseIfLeak(fileText, needles, { label, issueNumber });

  const wireframeAllowedPaths =
    kind === ARTIFACT_KINDS.UX && project
      ? listWireframeAllowedPaths({ clonePath, project, issueNumber })
      : null;

  if (wireframeAllowedPaths?.length) {
    for (const path of wireframeAllowedPaths) {
      if (path === artifactPath) continue;
      let companion = null;
      try {
        companion = readFileSync(join(clonePath, path), 'utf8');
      } catch {
        companion = null;
      }
      if (companion !== null) await refuseIfLeak(companion, needles, { label, issueNumber });
    }
  }

  const revision = await commitArtifactRevision({
    clonePath,
    artifactPath,
    issueNumber,
    taskId,
    branch,
    headBefore,
    githubToken,
    logger,
    kind,
    revertOthers,
    allowedPaths: wireframeAllowedPaths,
  });

  let summary = null;
  let needs = null;
  let bodyMarkdown = fileText;
  try {
    const latest = readFileSync(join(clonePath, artifactPath), 'utf8');
    summary = extractSummary(latest);
    needs = extractNeedsFromYou(latest);
    bodyMarkdown = latest;
  } catch {
    // Missing file — card may still link a prior sha.
  }

  // The Instructions card shows the execute scaffold, whose "pass/fail" placeholder would read as a result.
  const testStatus =
    kind === ARTIFACT_KINDS.TEST && !cardKind ? testStatusFromMarkdown(bodyMarkdown) : null;

  const wireframePaths =
    kind === ARTIFACT_KINDS.UX && project
      ? listWireframePaths({ clonePath, project, issueNumber })
      : [];

  const cardName = cardKind || kind;
  const body = renderArtifactCard({
    kind,
    cardKind,
    owner,
    repo,
    artifactPath,
    summary,
    needs,
    bodyMarkdown,
    prNumber,
    prUrl,
    testStatus,
    wireframePaths,
    ...revision,
  });
  if (!body) {
    throw new Error(`${artifactPath} has never been committed and the agent did not write it`);
  }
  await refuseIfLeak(body, needles, { label, issueNumber });
  await gh.upsertIssueComment({
    owner,
    repo,
    issueNumber,
    marker: cardMarker(cardName),
    body,
  });
  logger.log(
    `[Task] ${label} ${revision.changed ? `linked ${kind} revision ${revision.revision}` : `${cardName} unchanged; card upserted`}`
  );
}

/**
 * Reactions mark progress without a comment: 👀 when a run starts, 🚀 when it finishes, and 👎 when it
 * fails. GitHub has no ❌ reaction, so 👎 is the closest. Reactions do not notify the thread.
 * A failed reaction is logged, never thrown: the run's outcome is already recorded in the queue.
 */
async function reactToTrigger(ctx, { task, owner, repo, issueNumber, label, content }) {
  const commentId = task.context?.trigger?.comment_id ?? null;
  try {
    const gh = createGithubClient({ token: ctx.config.secrets.GITHUB_TOKEN, logger });
    await gh.addReaction({ owner, repo, issueNumber, commentId, content });
  } catch (err) {
    logger.warn(`[Task] ${label} could not add reaction: ${err.message}`);
  }
}

/**
 * Commit status on the pushed SHA for execute and test runs. It lands on the PR and the commit, so
 * a reviewer sees the result without a new issue comment.
 */
async function reportCommitStatus(ctx, { action, owner, repo, clonePath, testPath, ok, label }) {
  const contextName = isExecuteAction(action) ? 'execute' : 'test';
  try {
    const sha = (await readHeadSha(clonePath)).toLowerCase();
    const testStatus = isTestAction(action) && ok
      ? testStatusFromMarkdown(readFileSync(join(clonePath, testPath), 'utf8'))
      : null;
    const state = ok && testStatus !== 'fail' ? 'success' : 'failure';
    const description = !ok
      ? 'Run did not finish cleanly; see the issue or queue'
      : isExecuteAction(action)
        ? 'Execute finished and pushed'
        : `Test results: ${testStatus || 'no verdict'}`;
    const gh = createGithubClient({ token: ctx.config.secrets.GITHUB_TOKEN, logger });
    await gh.createCommitStatus({
      owner,
      repo,
      sha,
      state,
      context: `tmt-agent/${contextName}`,
      description,
      targetUrl: artifactPermalink({ owner, repo, sha, path: testPath }),
    });
  } catch (err) {
    logger.warn(`[Task] ${label} could not post the ${contextName} commit status: ${err.message}`);
  }
}

/**
 * Comment the preview URL for whatever the agent just pushed.
 *
 * Execute tasks only: a plan task pushes nothing but the plan file, so its deployment is a preview of
 * the base branch and tells nobody anything.
 *
 * Execute always leaves a comment about the preview so a missing URL is never silent. It posts the
 * URL when a deployment exists, and otherwise says why not: the agent's commits never reached
 * GitHub, the branch changed nothing outside the artifact folders, or the hosting integration
 * reported no deployment for the pushed commit.
 */
async function commentPreviewUrl(
  ctx,
  {
    gh,
    owner,
    repo,
    issueNumber,
    branch,
    defaultBranch,
    clonePath,
    action,
    label,
    needles,
    prUrl = null,
    pushNote = null,
    artifactPrefixes = ARTIFACT_PATH_PREFIXES,
  }
) {
  const { preview } = ctx.config;
  if (!preview.enabled || action !== ACTIONS.EXECUTE) return;

  const post = async (body) => {
    await refuseIfLeak(body, needles, { label, issueNumber });
    await gh.commentOnIssue({ owner, repo, issueNumber, body });
  };

  try {
    const githubToken = ctx.config.secrets.GITHUB_TOKEN;
    const sha = await readPushedSha({ clonePath, branch, githubToken });
    if (!sha) {
      logger.warn(`[Task] ${label} could not read the pushed commit; skipping the preview comment`);
      return;
    }

    // The remote tip must be the agent's work, or a deployment would preview something older.
    const head = (await readHeadSha(clonePath)).toLowerCase();
    // pushNote alone is not enough: the TEST.md publish pushes the whole branch and may have fixed it.
    if (sha.toLowerCase() !== head) {
      const body = renderPreviewNote({ reason: 'unpushed', branch, sha, headSha: head, detail: pushNote });
      await post(body);
      logger.warn(`[Task] ${label} preview skipped: agent commits are not on origin`);
      return;
    }

    // A branch that only differs from base under .agent/ deploys the base branch's code.
    const changed = await changedPathsFromBase({
      clonePath,
      baseRef: `origin/${defaultBranch}`,
      head: sha,
    });
    if (changed && !hasProductChanges(changed, artifactPrefixes)) {
      await post(renderPreviewNote({ reason: 'no-product-changes', branch, baseBranch: defaultBranch }));
      logger.log(`[Task] ${label} preview skipped: no product changes on ${branch}`);
      return;
    }

    const startedAt = Date.now();
    const previews = await awaitPreviews({
      gh,
      owner,
      repo,
      sha,
      graceMs: preview.graceMs,
      timeoutMs: preview.timeoutMs,
      intervalMs: preview.intervalMs,
    });

    const body = renderPreviewComment({ previews, branch, sha });
    if (!body) {
      await post(
        renderPreviewNote({
          reason: 'no-deployment',
          branch,
          sha,
          prUrl,
          waitedMs: Date.now() - startedAt,
        })
      );
      logger.log(`[Task] ${label} no deployment reported for ${sha.slice(0, 7)}`);
      return;
    }

    await post(body);
    logger.log(`[Task] ${label} commented ${previews.length} preview URL(s)`);
  } catch (err) {
    // The work is already pushed and the task already succeeded. A hosting integration being slow,
    // absent, or rate-limited is not a reason to report that back as a failed task.
    logger.warn(`[Task] ${label} could not comment the preview URL: ${err.message}`);
  }
}

function describeFailure({ result, exitCode, paths }) {
  const tail = readLogTail(paths, 4000);
  const header = result.valid
    ? `agent exited ${result.exitCode}${result.reason ? ` (${result.reason})` : ''}`
    : result.present
      ? `runner result was unusable: ${result.reason}`
      : `runner produced no result.json (container exit ${exitCode ?? 'unknown'})`;
  return sanitizeText(tail ? `${header}\n\n--- log tail ---\n${tail}` : header, 8000);
}

/**
 * Holds the lease while the container runs, and doubles as the cancellation watch: a heartbeat that
 * comes back "not applied" means the row left processing, which is how a closed issue or an expired
 * lease reaches a container that is still working.
 *
 * Host-only tasks (e.g. `agent:stage`) pass `containerName` null and a longer `leaseSeconds` so
 * Cloud Build can outlast the default poll lease without a runner to stop.
 */
function startHeartbeat(ctx, task, containerName, label, { leaseSeconds } = {}) {
  const intervalMs = Math.max(ctx.config.task.heartbeatSeconds, 5) * 1000;

  const timer = setInterval(async () => {
    try {
      const { applied } = await ctx.queue.heartbeat(
        task.id,
        leaseSeconds ? { leaseSeconds } : {}
      );
      if (applied) return;

      logger.warn(
        `[Task] ${label} is no longer processing upstream` +
          (containerName ? `; stopping ${containerName}` : '')
      );
      clearInterval(timer);
      if (containerName) await ctx.docker.stop(containerName);
    } catch (err) {
      logger.warn(`[Task] ${label} heartbeat failed: ${err.message}`);
    }
  }, intervalMs);

  return () => clearInterval(timer);
}

/** Lease extension while stage merge + Cloud Run deploy run on the host (no runner). */
const STAGE_LEASE_SECONDS = 2 * 60 * 60;

/**
 * Merge agent/issue-N into default_branch, sync local_path, run stage_deploy. No Docker runner.
 */
async function handleStageTask(ctx, task, project, label) {
  const { config, queue } = ctx;
  const issueNumber = task.github_issue_number;
  const [owner, repoName] = project.repo.split('/');
  const gh = createGithubClient({ token: config.secrets.GITHUB_TOKEN, logger });
  const stopHeartbeat = startHeartbeat(ctx, task, null, label, {
    leaseSeconds: STAGE_LEASE_SECONDS,
  });

  try {
    if (!projectHasStageDeploy(project)) {
      const body = renderStageComment({
        defaultBranch: project.default_branch,
        taskBranch: `agent/issue-${issueNumber}`,
        stageSha: null,
        stageUrls: project.stage_urls,
        deployOk: false,
        landed: false,
        error:
          'Staging is not configured for this project. Set local_path, stage_urls, and ' +
          'stage_deploy in orchestrator.json (and stage_label in projects.json).',
      });
      await gh.commentOnIssue({ owner, repo: repoName, issueNumber, body });
      await queue.fail(task.id, 'staging not configured for this project', { tokenUsage: null });
      return;
    }

    ensureWorkdir(config.paths);

    const result = await runStagePipeline({
      project,
      mirrorsDir: config.paths.mirrors,
      clonesDir: config.paths.clones,
      issueNumber,
      taskId: task.id,
      githubToken: config.secrets.GITHUB_TOKEN,
      logger,
    });

    const body = renderStageComment({
      defaultBranch: result.defaultBranch,
      taskBranch: result.taskBranch,
      stageSha: result.stageSha,
      stageUrls: result.stageUrls,
      deployOk: true,
    });
    await gh.commentOnIssue({ owner, repo: repoName, issueNumber, body });
    await queue.complete(task.id, { tokenUsage: null });
    logger.log(`[Task] ${label} stage — landed and deployed ${result.stageSha.slice(0, 7)}`);
  } catch (err) {
    const landed = Boolean(err.landed);
    const body = renderStageComment({
      defaultBranch: err.defaultBranch || project.default_branch,
      taskBranch: err.taskBranch || `agent/issue-${issueNumber}`,
      stageSha: err.stageSha || null,
      stageUrls: err.stageUrls || project.stage_urls,
      deployOk: false,
      landed,
      error: err.message,
    });
    try {
      await gh.commentOnIssue({ owner, repo: repoName, issueNumber, body });
    } catch (commentErr) {
      logger.warn(`[Task] ${label} stage comment failed: ${commentErr.message}`);
    }
    await queue.fail(task.id, sanitizeText(err.message, 2000), { tokenUsage: null });
    logger.error(`[Task] ${label} stage failed: ${err.message}`);
  } finally {
    stopHeartbeat();
  }
}

/** Waits for the container, stopping it if it outlives TASK_TIMEOUT_MS. */
async function waitForContainer(ctx, containerName, label) {
  const timeoutMs = ctx.config.task.timeoutMs;
  let timer;

  const timeout = new Promise((resolvePromise) => {
    timer = setTimeout(async () => {
      logger.warn(`[Task] ${label} exceeded ${timeoutMs}ms; stopping ${containerName}`);
      // The entrypoint's SIGTERM trap writes result.json before the stop timeout elapses.
      await ctx.docker.stop(containerName);
      resolvePromise(null);
    }, timeoutMs);
  });

  try {
    return await Promise.race([ctx.docker.wait(containerName), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function cleanupArtifacts(ctx, { label, containerName, clonePath, workspaceId, taskDir, succeeded }) {
  const policy = ctx.config.task.keepArtifacts;
  const keep = policy === 'always' || (policy === 'on-failure' && !succeeded);

  await ctx.docker.remove(containerName);

  if (keep) {
    logger.log(`[Task] ${label} artifacts kept at ${clonePath || taskDir}`);
    return;
  }

  for (const path of [clonePath, taskDir]) {
    if (!path) continue;
    try {
      rmSync(path, { recursive: true, force: true });
    } catch (err) {
      logger.warn(`[Task] ${label} could not remove ${path}: ${err.message}`);
    }
  }
  if (workspaceId && ctx.herdrAvailable) await ctx.herdr.closeWorkspace(workspaceId);
}

async function reportProxyLeaks(ctx, coalescer) {
  const proxy = ctx.proxy;
  if (!proxy?.adminSecret) return;
  try {
    const events = await drainSecurityEvents({
      adminPort: proxy.adminPort,
      adminSecret: proxy.adminSecret,
    });
    for (const event of events) {
      const names = (Array.isArray(event.needles) ? event.needles : []).filter((name) => typeof name === 'string');
      if (!names.length) continue;
      const key = `${event.host || ''}\0${event.method || ''}\0${[...names].sort().join(',')}`;
      if (!coalescer.allow(key)) continue;
      await notifyAdmin({
        title: 'tmt leak',
        tags: 'rotating_light',
        body: `Credential proxy refused a ${event.method || 'request'} to ${event.host || 'unknown host'}: ${names.join(', ')}`,
      });
    }
  } catch (err) {
    logger.warn(`[Proxy] could not read security events: ${err.message}`);
  }
}

/**
 * Self-scheduling poll loop.
 *
 * A bare setInterval over an async function would overlap runs whenever a poll outlasts the
 * interval. This waits for each cycle, and stops asking for work while the in-flight cap is full.
 */
function startPolling(ctx) {
  const { intervalMs, jitterMs, maxConcurrent, worker } = ctx.config.poll;
  const proxyLeaks = createCoalescer();
  let inFlight = 0;
  let stopped = false;
  let timer = null;

  async function cycle() {
    if (stopped) return;

    try {
      await reportProxyLeaks(ctx, proxyLeaks);
      while (!stopped && inFlight < maxConcurrent) {
        const task = await ctx.queue.poll({ worker, projectSlugs: ctx.config.slugs() });
        if (!task) break;

        inFlight += 1;
        logger.log(
          `[Poll] leased ${task.project_slug} #${task.github_issue_number} ` +
            `(${task.action}, attempt ${task.attempts}) — ${inFlight}/${maxConcurrent} in flight`
        );

        // Deliberately not awaited: tasks run concurrently up to the cap.
        handleTask(ctx, task)
          .catch((err) => logger.error(`[Task] unhandled: ${err.message}`))
          .finally(() => {
            inFlight -= 1;
          });
      }
    } catch (err) {
      logger.warn(`[Poll] ${err.message}`);
    }

    if (stopped) return;
    timer = setTimeout(cycle, intervalMs + Math.floor(Math.random() * jitterMs));
  }

  cycle();

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
    get inFlight() {
      return inFlight;
    },
  };
}

export async function main() {
  const config = loadConfig();
  ensureWorkdir(config.paths);

  const queue = createQueueClient({
    host: config.queue.host,
    port: config.queue.port,
    socketPath: config.queue.socketPath,
    timeoutMs: config.queue.timeoutMs,
    token: config.secrets.AGENT_POLL_SECRET,
  });

  const docker = createDocker({ logger, dryRun: config.dryRun });
  const { herdr, available: herdrAvailable } = await resolveHerdrSurface({
    bin: config.herdr.bin,
    required: config.herdr.required,
    logger,
    dryRun: config.dryRun,
  });

  const ctx = {
    config,
    queue,
    docker,
    herdr,
    herdrAvailable,
    store: createStore(config.paths.state),
  };

  await bootChecks(ctx);

  const poller = startPolling(ctx);
  logger.log(
    `[Orchestrator] polling every ${config.poll.intervalMs}ms, up to ` +
      `${config.poll.maxConcurrent} concurrent task(s)`
  );

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.log(
      `[Orchestrator] shutting down; ${poller.inFlight} task(s) still in flight will finish ` +
        'and report their own result.'
    );
    poller.stop();
    // Leases keep running containers alive; the reaper requeues anything that dies unreported.
    setTimeout(() => process.exit(0), 1000).unref();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const invokedDirectly =
  process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop());
if (invokedDirectly) {
  main().catch((err) => {
    logger.error(`[Orchestrator] ${err.message}`);
    process.exit(1);
  });
}
