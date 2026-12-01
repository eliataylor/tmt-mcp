import assert from 'node:assert/strict';
import test, { describe } from 'node:test';

import {
  ARTIFACT_KINDS,
  CARD_KINDS,
  cardMarker,
  isTmtCardComment,
  renderArtifactCard,
  testStatusFromMarkdown,
} from '../orchestrator/artifacts.mjs';
import { createGithubClient } from '../orchestrator/github.mjs';

const quiet = { log() {}, warn() {} };

/** Records each request and answers 200/201 with an empty object. */
function recordingFetch() {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
    return new Response(JSON.stringify({ id: 1 }), { status: 201 });
  };
  return { calls, fetchImpl };
}

const CARD = {
  owner: 'o',
  repo: 'r',
  artifactPath: '.agent/plans/42/TEST.md',
  changed: true,
  sha: 'abcdef0123456789',
  prevSha: null,
  revision: 1,
  summary: 'Instructions for the employer criterion.',
  needs: null,
  bodyMarkdown: '# Test\n\n## Instructions\n\n- run the suite\n',
};

describe('instructions card', () => {
  test('has its own marker, separate from the TEST results card', () => {
    const instructions = renderArtifactCard({
      ...CARD,
      kind: ARTIFACT_KINDS.TEST,
      cardKind: CARD_KINDS.INSTRUCTIONS,
    });
    const results = renderArtifactCard({ ...CARD, kind: ARTIFACT_KINDS.TEST });

    assert.ok(instructions.startsWith(cardMarker(CARD_KINDS.INSTRUCTIONS)));
    assert.ok(results.startsWith(cardMarker(ARTIFACT_KINDS.TEST)));
    assert.notEqual(cardMarker(CARD_KINDS.INSTRUCTIONS), cardMarker(ARTIFACT_KINDS.TEST));
  });

  test('is titled as instructions but still shows the TEST.md file', () => {
    const body = renderArtifactCard({
      ...CARD,
      kind: ARTIFACT_KINDS.TEST,
      cardKind: CARD_KINDS.INSTRUCTIONS,
    });
    assert.match(body, /### Test instructions/);
    assert.match(body, /Full TEST\.md/);
  });

  test('both cards are recognised as tmt cards, so agent context skips them', () => {
    const instructions = renderArtifactCard({ ...CARD, kind: ARTIFACT_KINDS.TEST, cardKind: CARD_KINDS.INSTRUCTIONS });
    const results = renderArtifactCard({ ...CARD, kind: ARTIFACT_KINDS.TEST });
    assert.equal(isTmtCardComment(instructions), true);
    assert.equal(isTmtCardComment(results), true);
  });

  test('without a cardKind the marker and title stay as before', () => {
    const body = renderArtifactCard({ ...CARD, kind: ARTIFACT_KINDS.PLAN });
    assert.ok(body.startsWith(cardMarker(ARTIFACT_KINDS.PLAN)));
    assert.match(body, /### System design/);
  });
});

describe('testStatusFromMarkdown', () => {
  test('reads a verdict only from the Results section', () => {
    assert.equal(testStatusFromMarkdown('## Instructions\n\nrun pass/fail checks\n'), null);
    assert.equal(testStatusFromMarkdown('## Results\n\nPASS: 12 tests\n'), 'pass');
    assert.equal(testStatusFromMarkdown('## Results\n\nFAIL: login spec\n'), 'fail');
    assert.equal(testStatusFromMarkdown('## Results\n\nall passed\n'), 'pass');
  });

  test('the execute scaffold placeholder reads as pass, so the Instructions card must not ask', () => {
    // The scaffold says "Last run: pass/fail" under Results before anything has run. The helper
    // cannot tell that apart from a verdict, so publishArtifactRevision skips it for INSTRUCTIONS.
    const scaffold = '## Instructions\n\n- x\n\n## Results\n\nLast run: pass/fail, exit codes, log excerpts.\n';
    assert.equal(testStatusFromMarkdown(scaffold), 'pass');
  });

  test('empty or missing input has no verdict', () => {
    assert.equal(testStatusFromMarkdown(null), null);
    assert.equal(testStatusFromMarkdown(''), null);
  });
});

describe('github reactions', () => {
  test('a reaction on the trigger comment uses the comment endpoint', async () => {
    const { calls, fetchImpl } = recordingFetch();
    const gh = createGithubClient({ token: 't', fetchImpl, logger: quiet });

    await gh.addReaction({ owner: 'o', repo: 'r', issueNumber: 42, commentId: 9001, content: 'eyes' });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'POST');
    assert.match(calls[0].url, /\/repos\/o\/r\/issues\/comments\/9001\/reactions$/);
    assert.deepEqual(calls[0].body, { content: 'eyes' });
  });

  test('with no comment id (the issue body triggered it) the issue endpoint is used', async () => {
    const { calls, fetchImpl } = recordingFetch();
    const gh = createGithubClient({ token: 't', fetchImpl, logger: quiet });

    await gh.addReaction({ owner: 'o', repo: 'r', issueNumber: 42, commentId: null, content: 'rocket' });

    assert.match(calls[0].url, /\/repos\/o\/r\/issues\/42\/reactions$/);
    assert.deepEqual(calls[0].body, { content: 'rocket' });
  });
});

describe('github commit statuses', () => {
  test('posts a state, context and target URL on the given SHA', async () => {
    const { calls, fetchImpl } = recordingFetch();
    const gh = createGithubClient({ token: 't', fetchImpl, logger: quiet });

    await gh.createCommitStatus({
      owner: 'o',
      repo: 'r',
      sha: 'abcdef0123456789',
      state: 'success',
      context: 'tmt-agent/test',
      description: 'Test results: pass',
      targetUrl: 'https://github.com/o/r/blob/abcdef0123456789/.agent/plans/42/TEST.md',
    });

    assert.equal(calls[0].method, 'POST');
    assert.match(calls[0].url, /\/repos\/o\/r\/statuses\/abcdef0123456789$/);
    assert.deepEqual(calls[0].body, {
      state: 'success',
      context: 'tmt-agent/test',
      description: 'Test results: pass',
      target_url: 'https://github.com/o/r/blob/abcdef0123456789/.agent/plans/42/TEST.md',
    });
  });

  test('descriptions are capped at GitHub\'s 140 characters', async () => {
    const { calls, fetchImpl } = recordingFetch();
    const gh = createGithubClient({ token: 't', fetchImpl, logger: quiet });

    await gh.createCommitStatus({
      owner: 'o',
      repo: 'r',
      sha: 'abc',
      state: 'failure',
      context: 'tmt-agent/execute',
      description: 'x'.repeat(300),
    });

    assert.equal(calls[0].body.description.length, 140);
    assert.equal('target_url' in calls[0].body, false);
  });
});
