import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  landOnStageBranch,
  normalizeStageDeploy,
  projectHasStageDeploy,
  renderStageComment,
  resolveDeployCwd,
  runStageDeploy,
  withStageLock,
} from '../orchestrator/stage.mjs';
import { isStageAction, needsTaskBranch } from '../orchestrator/artifacts.mjs';
import { ACTIONS } from '../src/triggers.mjs';
import { expandHomePath } from '../orchestrator/config.mjs';

function gitQuiet(cwd, args) {
  execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' });
}

/** Bare remote + working clone with `stage` and `agent/issue-{n}`. */
function setupRemoteWithTask({ issueNumber = 42, conflict = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'stage-remote-'));
  const bare = join(root, 'remote.git');
  const work = join(root, 'work');
  execFileSync('git', ['init', '--bare', '-q', bare]);
  execFileSync('git', ['clone', '-q', bare, work]);
  gitQuiet(work, ['config', 'user.name', 'test']);
  gitQuiet(work, ['config', 'user.email', 'test@example.com']);
  gitQuiet(work, ['config', 'commit.gpgsign', 'false']);

  writeFileSync(join(work, 'app.txt'), 'base\n');
  gitQuiet(work, ['add', 'app.txt']);
  gitQuiet(work, ['commit', '-q', '-m', 'init']);
  gitQuiet(work, ['branch', '-M', 'stage']);
  gitQuiet(work, ['push', '-q', '-u', 'origin', 'stage']);

  const taskBranch = `agent/issue-${issueNumber}`;
  gitQuiet(work, ['checkout', '-q', '-b', taskBranch]);
  writeFileSync(join(work, 'app.txt'), conflict ? 'task-conflict\n' : 'task-change\n');
  writeFileSync(join(work, 'feature.txt'), 'from task\n');
  gitQuiet(work, ['add', 'app.txt', 'feature.txt']);
  gitQuiet(work, ['commit', '-q', '-m', `issue ${issueNumber}`]);
  gitQuiet(work, ['push', '-q', '-u', 'origin', taskBranch]);

  if (conflict) {
    gitQuiet(work, ['checkout', '-q', 'stage']);
    writeFileSync(join(work, 'app.txt'), 'stage-conflict\n');
    gitQuiet(work, ['add', 'app.txt']);
    gitQuiet(work, ['commit', '-q', '-m', 'stage diverged']);
    gitQuiet(work, ['push', '-q', 'origin', 'stage']);
    gitQuiet(work, ['checkout', '-q', taskBranch]);
  }

  return { root, bare, work, taskBranch, issueNumber };
}

describe('stage helpers', () => {
  test('isStageAction and needsTaskBranch', () => {
    assert.equal(isStageAction(ACTIONS.STAGE), true);
    assert.equal(needsTaskBranch(ACTIONS.STAGE), false);
    assert.equal(needsTaskBranch(ACTIONS.EXECUTE), true);
  });

  test('expandHomePath expands ~/ prefix', () => {
    assert.ok(expandHomePath('~/Developer/x').endsWith('/Developer/x'));
    assert.equal(expandHomePath(null), null);
  });

  test('projectHasStageDeploy requires urls, deploy, and local_path', () => {
    assert.equal(projectHasStageDeploy({}), false);
    assert.equal(
      projectHasStageDeploy({
        local_path: '/tmp/x',
        stage_urls: ['https://example.com'],
        stage_deploy: [{ cwd: 'a', argv: ['true'] }],
      }),
      true
    );
  });

  test('normalizeStageDeploy rejects --prod and bad cwd', () => {
    assert.throws(
      () =>
        normalizeStageDeploy([
          { cwd: 'stack/django', argv: ['bash', 'deploy/cloud-run.sh', '--prod'] },
        ]),
      /--prod/
    );
    assert.throws(
      () => normalizeStageDeploy([{ cwd: '../escape', argv: ['echo', 'hi'] }]),
      /relative/
    );
    assert.deepEqual(normalizeStageDeploy([{ cwd: 'stack/django', argv: ['bash', 'x.sh'] }]), [
      { cwd: 'stack/django', argv: ['bash', 'x.sh'] },
    ]);
  });

  test('resolveDeployCwd stays under local_path', () => {
    const base = mkdtempSync(join(tmpdir(), 'deploy-cwd-'));
    assert.equal(resolveDeployCwd(base, 'stack/django'), join(base, 'stack/django'));
    assert.throws(() => resolveDeployCwd(base, '../outside'), /escapes/);
    rmSync(base, { recursive: true, force: true });
  });

  test('renderStageComment covers success, deploy fail after land, and merge fail', () => {
    const ok = renderStageComment({
      defaultBranch: 'stage',
      taskBranch: 'agent/issue-1',
      stageSha: 'abcdef0123456789',
      stageUrls: ['https://api.stage.example.com'],
      deployOk: true,
    });
    assert.match(ok, /Landed/);
    assert.match(ok, /abcdef0/);
    assert.match(ok, /api\.stage\.example\.com/);

    const landed = renderStageComment({
      defaultBranch: 'stage',
      taskBranch: 'agent/issue-1',
      stageSha: 'abcdef0123456789',
      stageUrls: ['https://x'],
      deployOk: false,
      landed: true,
      error: 'cloud-run failed',
    });
    assert.match(landed, /deploy failed/);
    assert.match(landed, /cloud-run failed/);

    const failed = renderStageComment({
      defaultBranch: 'stage',
      taskBranch: 'agent/issue-1',
      stageSha: null,
      stageUrls: [],
      deployOk: false,
      landed: false,
      error: 'merge conflict',
    });
    assert.match(failed, /Could not land/);
  });
});

describe('withStageLock', () => {
  test('serializes work for the same slug', async () => {
    const order = [];
    await Promise.all([
      withStageLock('demo', async () => {
        order.push('a-start');
        await new Promise((r) => setTimeout(r, 40));
        order.push('a-end');
      }),
      withStageLock('demo', async () => {
        order.push('b-start');
        order.push('b-end');
      }),
    ]);
    assert.deepEqual(order, ['a-start', 'a-end', 'b-start', 'b-end']);
  });
});

describe('runStageDeploy', () => {
  test('invokes argv under local_path cwd and fails on non-zero', async () => {
    const localPath = mkdtempSync(join(tmpdir(), 'stage-deploy-'));
    mkdirSync(join(localPath, 'stack/django'), { recursive: true });
    const calls = [];
    const runFn = async (file, args, opts) => {
      calls.push({ file, args, cwd: opts.cwd });
      return { code: 0, stdout: '', stderr: '' };
    };
    await runStageDeploy({
      localPath,
      stageDeploy: [{ cwd: 'stack/django', argv: ['bash', 'deploy/cloud-run.sh', '.env'] }],
      runFn,
      logger: { log() {} },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, 'bash');
    assert.deepEqual(calls[0].args, ['deploy/cloud-run.sh', '.env']);
    assert.equal(calls[0].cwd, join(localPath, 'stack/django'));
    assert.equal(calls[0].args.includes('--prod'), false);

    await assert.rejects(
      () =>
        runStageDeploy({
          localPath,
          stageDeploy: [{ cwd: 'stack/django', argv: ['false'] }],
          runFn: async () => ({ code: 1, stdout: '', stderr: 'boom' }),
          logger: { log() {} },
        }),
      /exited 1/
    );
    rmSync(localPath, { recursive: true, force: true });
  });
});

describe('landOnStageBranch', () => {
  test('merges task branch into stage and advances the remote tip', async () => {
    const { root, bare, issueNumber, taskBranch } = setupRemoteWithTask();
    const mirrors = mkdtempSync(join(tmpdir(), 'stage-mirrors-'));
    const clones = mkdtempSync(join(tmpdir(), 'stage-clones-'));

    const before = execFileSync('git', ['--git-dir', bare, 'rev-parse', 'stage'], {
      encoding: 'utf8',
    }).trim();

    const result = await landOnStageBranch({
      mirrorsDir: mirrors,
      clonesDir: clones,
      slug: 'strongmsp',
      fetchUrl: bare,
      pushUrl: bare,
      localPath: null,
      issueNumber,
      taskId: 'task-merge-ok',
      defaultBranch: 'stage',
      logger: { log() {} },
    });

    const after = execFileSync('git', ['--git-dir', bare, 'rev-parse', 'stage'], {
      encoding: 'utf8',
    }).trim();
    assert.notEqual(after, before);
    assert.equal(result.stageSha, after);
    assert.equal(result.taskBranch, taskBranch);

    const tree = execFileSync('git', ['--git-dir', bare, 'show', 'stage:feature.txt'], {
      encoding: 'utf8',
    });
    assert.match(tree, /from task/);

    rmSync(root, { recursive: true, force: true });
    rmSync(mirrors, { recursive: true, force: true });
    rmSync(clones, { recursive: true, force: true });
  });

  test('conflict leaves remote stage tip unchanged', async () => {
    const { root, bare, issueNumber } = setupRemoteWithTask({ conflict: true });
    const mirrors = mkdtempSync(join(tmpdir(), 'stage-mirrors-'));
    const clones = mkdtempSync(join(tmpdir(), 'stage-clones-'));
    const before = execFileSync('git', ['--git-dir', bare, 'rev-parse', 'stage'], {
      encoding: 'utf8',
    }).trim();

    await assert.rejects(
      () =>
        landOnStageBranch({
          mirrorsDir: mirrors,
          clonesDir: clones,
          slug: 'strongmsp',
          fetchUrl: bare,
          pushUrl: bare,
          localPath: null,
          issueNumber,
          taskId: 'task-merge-conflict',
          defaultBranch: 'stage',
          logger: { log() {} },
        }),
      /conflict|failed/i
    );

    const after = execFileSync('git', ['--git-dir', bare, 'rev-parse', 'stage'], {
      encoding: 'utf8',
    }).trim();
    assert.equal(after, before);

    rmSync(root, { recursive: true, force: true });
    rmSync(mirrors, { recursive: true, force: true });
    rmSync(clones, { recursive: true, force: true });
  });
});
