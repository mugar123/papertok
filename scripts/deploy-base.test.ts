import test from 'node:test';
import assert from 'node:assert/strict';
import { deployBaseProblem } from './deploy-base.ts';

const main = '4f2c9d1e8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d';
const other = '0123456789abcdef0123456789abcdef01234567';

test('a commit that contains the fetched origin/main may deploy', () => {
  assert.equal(deployBaseProblem({ fetchError: null, main, contained: true }, undefined), null);
  assert.equal(deployBaseProblem({ fetchError: null, main, contained: true }, ''), null);
});

test('a commit without origin/main is refused and told to rebase', () => {
  const problem = deployBaseProblem({ fetchError: null, main, contained: false }, undefined);
  assert.match(problem ?? '', /^HEAD does not contain origin\/main \(4f2c9d1e8a7b\)\./);
  assert.match(problem ?? '', /git fetch origin main && git rebase origin\/main/);
  assert.match(problem ?? '', /DEPLOY_WORKER_WITHOUT_MAIN=4f2c9d1e8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d\. Nothing was built or deployed\.$/);
});

test('naming the commit that is left out lets the deploy start, and any other value does not', () => {
  assert.equal(deployBaseProblem({ fetchError: null, main, contained: false }, main), null);
  for (const value of [other, 'true', '1', main.slice(0, 12), '']) {
    assert.match(deployBaseProblem({ fetchError: null, main, contained: false }, value) ?? '', /^HEAD does not contain origin\/main/, value);
  }
  assert.match(deployBaseProblem({ fetchError: null, main, contained: false }, other) ?? '', /DEPLOY_WORKER_WITHOUT_MAIN names another commit\./);
});

test('a failed fetch is refused even when the last fetched origin/main is contained', () => {
  const problem = deployBaseProblem({ fetchError: 'Could not resolve host: github.com', main, contained: true }, undefined);
  assert.match(problem ?? '', /^git fetch origin main failed \(Could not resolve host: github\.com\)/);
  assert.match(problem ?? '', /Nothing was built or deployed\.$/);
  assert.equal(deployBaseProblem({ fetchError: 'Could not resolve host: github.com', main, contained: true }, main), null);
});

test('a checkout with no origin/main at all cannot be let through', () => {
  for (const value of [undefined, other, 'null']) {
    assert.match(
      deployBaseProblem({ fetchError: "'origin' does not appear to be a git repository", main: null, contained: false }, value) ?? '',
      /this checkout has no origin\/main to compare with[\s\S]*Nothing was built or deployed\.$/,
    );
  }
});
