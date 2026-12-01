import { existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { git, run } from './exec.mjs';
import {
  branchNameFor,
  clonePathFor,
  ensureMirror,
  pushBranch,
} from './repo.mjs';

/** Per-slug merge/deploy serialization so concurrent stage tasks do not race on the same branch. */
const stageLocks = new Map();

/**
 * Run `fn` while holding an exclusive lock for `slug`. Waiters queue FIFO.
 * @template T
 * @param {string} slug
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withStageLock(slug, fn) {
  const key = String(slug || '');
  const previous = stageLocks.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((resolveGate) => {
    release = resolveGate;
  });
  stageLocks.set(
    key,
    previous.then(
      () => gate,
      () => gate
    )
  );

  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
  }
}

/** True when the project has everything `agent:stage` needs on the host. */
export function projectHasStageDeploy(project) {
  return Boolean(
    project?.local_path &&
      Array.isArray(project.stage_urls) &&
      project.stage_urls.length > 0 &&
      Array.isArray(project.stage_deploy) &&
      project.stage_deploy.length > 0
  );
}

/**
 * Reject deploy argv that could hit production. Staging is the script default.
 * @param {unknown} stageDeploy
 * @returns {{ cwd: string, argv: string[] }[]}
 */
export function normalizeStageDeploy(stageDeploy) {
  if (!Array.isArray(stageDeploy) || !stageDeploy.length) {
    throw new Error('stage_deploy must be a non-empty array');
  }
  return stageDeploy.map((entry, index) => {
    if (!entry || typeof entry !== 'object') {
      throw new Error(`stage_deploy[${index}] must be an object with cwd and argv`);
    }
    const cwd = typeof entry.cwd === 'string' ? entry.cwd : '';
    const argv = Array.isArray(entry.argv) ? entry.argv.map(String) : [];
    if (!cwd || cwd.startsWith('/') || cwd.includes('..')) {
      throw new Error(
        `stage_deploy[${index}].cwd must be a relative path under local_path (no ..)`
      );
    }
    if (!argv.length) {
      throw new Error(`stage_deploy[${index}].argv must be a non-empty string array`);
    }
    if (argv.some((a) => a === '--prod')) {
      throw new Error(
        `stage_deploy[${index}].argv must not include --prod (staging deploys only)`
      );
    }
    return { cwd, argv };
  });
}

export function resolveDeployCwd(localPath, relativeCwd) {
  const base = resolve(localPath);
  const target = resolve(base, relativeCwd);
  if (target !== base && !target.startsWith(base + '/') && !target.startsWith(base + '\\')) {
    throw new Error(`deploy cwd escapes local_path: ${relativeCwd}`);
  }
  return target;
}

/**
 * Merge `agent/issue-{n}` into `default_branch` on the host and push.
 * Uses a throwaway clone from the mirror; does not touch local_path.
 */
export async function landOnStageBranch({
  mirrorsDir,
  clonesDir,
  slug,
  fetchUrl,
  pushUrl,
  localPath,
  issueNumber,
  taskId,
  defaultBranch,
  githubToken = null,
  logger = console,
}) {
  const taskBranch = branchNameFor(issueNumber);
  const mirror = await ensureMirror({
    mirrorsDir,
    slug,
    fetchUrl,
    localPath,
    logger,
  });

  const branches = (
    await git(mirror, { allowSsh: true }).capture([
      'for-each-ref',
      '--format=%(refname:strip=2)',
      'refs/heads',
    ])
  )
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  if (!branches.includes(defaultBranch)) {
    throw new Error(
      `default_branch "${defaultBranch}" is missing from the mirror. ` +
        `Present: ${branches.slice(0, 20).join(', ') || '(none)'}.`
    );
  }
  if (!branches.includes(taskBranch)) {
    throw new Error(
      `Task branch "${taskBranch}" is not on the remote. Run \`agent:execute\` (or another ` +
        'mode that pushes the task branch) before `agent:stage`.'
    );
  }

  const clonePath = clonePathFor(clonesDir, slug, issueNumber, `stage-${taskId}`);
  if (existsSync(clonePath)) rmSync(clonePath, { recursive: true, force: true });

  await run('git', ['clone', '--local', mirror, clonePath]);
  const g = git(clonePath, { githubToken });
  await g.run(['remote', 'set-url', 'origin', pushUrl]);

  await g.run(['switch', '-C', defaultBranch, `origin/${defaultBranch}`]);
  const baseSha = await g.capture(['rev-parse', 'HEAD']);

  const merge = await g.run(
    [
      'merge',
      '--no-ff',
      '-m',
      `chore(#${issueNumber}): land ${taskBranch} on ${defaultBranch}`,
      `origin/${taskBranch}`,
    ],
    { allowFailure: true }
  );

  if (merge.code !== 0) {
    await g.run(['merge', '--abort'], { allowFailure: true });
    const detail = [merge.stdout, merge.stderr].filter(Boolean).join('\n').trim();
    throw new Error(
      `Merge of ${taskBranch} into ${defaultBranch} conflicted or failed.\n${detail.slice(0, 2000)}`
    );
  }

  await pushBranch({ clonePath, branch: defaultBranch, githubToken });
  const stageSha = await g.capture(['rev-parse', 'HEAD']);
  logger.log(
    `[Stage] ${slug} #${issueNumber}: ${defaultBranch} ${baseSha.slice(0, 7)}..${stageSha.slice(0, 7)}`
  );

  return { clonePath, taskBranch, defaultBranch, baseSha, stageSha };
}

/**
 * Fast-forward local_path to origin/{defaultBranch} so deploy scripts build the tip just pushed.
 */
export async function syncLocalPathToStage({
  localPath,
  defaultBranch,
  expectedSha = null,
  githubToken = null,
  logger = console,
}) {
  if (!localPath || !existsSync(join(localPath, '.git'))) {
    throw new Error(`local_path is not a git checkout: ${localPath || '(missing)'}`);
  }

  // Host working tree — allow SSH if the checkout uses it; also support HTTPS + token.
  const g = git(localPath, { allowSsh: true, githubToken });

  const dirty = await g.capture(['status', '--porcelain']);
  if (dirty) {
    throw new Error(
      `local_path working tree is dirty; refuse to update ${defaultBranch} for deploy:\n` +
        dirty.split('\n').slice(0, 15).join('\n')
    );
  }

  await g.run(['fetch', 'origin', defaultBranch]);
  const current = await g.capture(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (current !== defaultBranch) {
    await g.run(['switch', defaultBranch]);
  }

  const pull = await g.run(['pull', '--ff-only', 'origin', defaultBranch], { allowFailure: true });
  if (pull.code !== 0) {
    const detail = [pull.stdout, pull.stderr].filter(Boolean).join('\n').trim();
    throw new Error(
      `Could not fast-forward local_path ${defaultBranch} to origin/${defaultBranch}.\n` +
        detail.slice(0, 1500)
    );
  }

  const head = await g.capture(['rev-parse', 'HEAD']);
  if (expectedSha && head.toLowerCase() !== String(expectedSha).toLowerCase()) {
    throw new Error(
      `local_path ${defaultBranch} is ${head.slice(0, 7)} after pull; expected ${String(expectedSha).slice(0, 7)}`
    );
  }

  logger.log(`[Stage] local_path on ${defaultBranch} at ${head.slice(0, 7)} (${localPath})`);
  return { head };
}

/**
 * Run configured host deploy commands under local_path.
 * @param {{ runFn?: typeof run }} [opts]
 */
export async function runStageDeploy({
  localPath,
  stageDeploy,
  runFn = run,
  logger = console,
}) {
  const steps = normalizeStageDeploy(stageDeploy);
  const results = [];

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const cwd = resolveDeployCwd(localPath, step.cwd);
    if (!existsSync(cwd)) {
      throw new Error(`deploy cwd does not exist: ${cwd}`);
    }
    const [file, ...args] = step.argv;
    logger.log(`[Stage] deploy[${i}] cwd=${cwd} ${step.argv.join(' ')}`);
    const outcome = await runFn(file, args, { cwd, allowFailure: true, maxBuffer: 16 * 1024 * 1024 });
    const tail = [outcome.stdout, outcome.stderr]
      .filter(Boolean)
      .join('\n')
      .trim()
      .slice(-4000);
    results.push({ index: i, cwd, argv: step.argv, code: outcome.code, tail });
    if (outcome.code !== 0) {
      throw Object.assign(
        new Error(`stage_deploy[${i}] exited ${outcome.code}: ${step.argv.join(' ')}`),
        { deployResults: results }
      );
    }
  }

  return results;
}

export function renderStageComment({
  defaultBranch,
  taskBranch,
  stageSha,
  stageUrls,
  deployOk,
  error = null,
  landed = false,
}) {
  const urls = (stageUrls || []).map((u) => `- ${u}`).join('\n');
  if (deployOk) {
    return [
      `Landed \`${taskBranch}\` on \`${defaultBranch}\` at \`${String(stageSha || '').slice(0, 7)}\` and deployed staging.`,
      '',
      urls || '_No stage_urls configured._',
      '',
      'Host deploy only — the Cursor runner was not used for this step.',
    ].join('\n');
  }

  if (landed) {
    return [
      `Landed \`${taskBranch}\` on \`${defaultBranch}\` at \`${String(stageSha || '').slice(0, 7)}\`, but **host deploy failed**.`,
      '',
      error ? `\`\`\`\n${String(error).slice(0, 2500)}\n\`\`\`` : '',
      urls ? `\nStage URLs (may still be on the previous revision):\n${urls}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  return [
    `Could not land \`${taskBranch}\` on \`${defaultBranch}\`.`,
    '',
    error ? `\`\`\`\n${String(error).slice(0, 2500)}\n\`\`\`` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** Full host path for stage work: merge, sync local_path, deploy. */
export async function runStagePipeline({
  project,
  mirrorsDir,
  clonesDir,
  issueNumber,
  taskId,
  githubToken,
  logger = console,
  runFn = run,
}) {
  if (!projectHasStageDeploy(project)) {
    throw new Error(
      'Staging is not configured for this project (need local_path, stage_urls, and stage_deploy).'
    );
  }

  const steps = normalizeStageDeploy(project.stage_deploy);
  const defaultBranch = project.default_branch;
  const localPath = project.local_path;

  return withStageLock(project.slug, async () => {
    const land = await landOnStageBranch({
      mirrorsDir,
      clonesDir,
      slug: project.slug,
      fetchUrl: project.fetch_url,
      pushUrl: project.push_url,
      localPath,
      issueNumber,
      taskId,
      defaultBranch,
      githubToken,
      logger,
    });

    try {
      await syncLocalPathToStage({
        localPath,
        defaultBranch,
        expectedSha: land.stageSha,
        githubToken,
        logger,
      });
      const deployResults = await runStageDeploy({
        localPath,
        stageDeploy: steps,
        runFn,
        logger,
      });
      return {
        ...land,
        deployOk: true,
        deployResults,
        stageUrls: project.stage_urls,
      };
    } catch (err) {
      err.landed = true;
      err.stageSha = land.stageSha;
      err.taskBranch = land.taskBranch;
      err.defaultBranch = land.defaultBranch;
      err.stageUrls = project.stage_urls;
      throw err;
    } finally {
      try {
        rmSync(land.clonePath, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  });
}
