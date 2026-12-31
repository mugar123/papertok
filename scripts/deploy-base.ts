// Whether a Worker deploy may start from the commit that is checked out.
//
// `wrangler deploy` uploads the working tree. A deploy from a branch without
// the latest commits of origin/main takes out of production what those commits
// changed, and nothing reports it afterwards. scripts/deploy-worker.ts asks
// here before it builds anything.

import { spawnSync } from 'node:child_process';

// Set to the origin/main commit a deploy leaves out, to deploy without it.
export const withoutMainVariable = 'DEPLOY_WORKER_WITHOUT_MAIN';

export type DeployBase = {
  // Why `git fetch origin main` failed; null when it fetched.
  fetchError: string | null;
  // origin/main as just fetched, or as last fetched when the fetch failed.
  main: string | null;
  // Whether that commit is HEAD or one of its ancestors.
  contained: boolean;
};

const nothingDone = 'Nothing was built or deployed.';

// The reason to refuse the deploy, or null when it may start.
export function deployBaseProblem(base: DeployBase, withoutMain: string | undefined) {
  if (base.fetchError === null && base.contained) return null;
  if (base.main !== null && withoutMain === base.main) return null;
  if (base.main === null) {
    return `git fetch origin main failed (${base.fetchError ?? 'no commit fetched'}) and this checkout has no origin/main to compare with, so the deploy could remove from production what main changed. Fix the origin remote and deploy again. ${nothingDone}`;
  }
  const stale = withoutMain ? ` ${withoutMainVariable} names another commit.` : '';
  if (base.fetchError !== null) {
    return `git fetch origin main failed (${base.fetchError}), so main may hold commits this deploy would remove from production. Fetch it and deploy again. To deploy knowing only the origin/main this checkout last fetched, set ${withoutMainVariable}=${base.main}.${stale} ${nothingDone}`;
  }
  return `HEAD does not contain origin/main (${base.main.slice(0, 12)}). wrangler deploy uploads this working tree, so production would lose what those commits changed. Run \`git fetch origin main && git rebase origin/main\`, or deploy from a worktree at origin/main. To deploy without those commits on purpose, such as returning production to an earlier commit, set ${withoutMainVariable}=${base.main}.${stale} ${nothingDone}`;
}

function git(...args: string[]) {
  // A fetch that needs a password fails instead of waiting for one.
  return spawnSync('git', args, { encoding: 'utf8', timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
}

export function readDeployBase(): DeployBase {
  const fetch = git('fetch', '--quiet', 'origin', 'main');
  const fetched = fetch.status === 0;
  const commit = git('rev-parse', '--verify', '--quiet', `${fetched ? 'FETCH_HEAD' : 'refs/remotes/origin/main'}^{commit}`);
  const main = commit.status === 0 ? commit.stdout.trim() : null;
  return {
    fetchError: fetched ? null : fetch.error?.message ?? (fetch.stderr.trim().split('\n').at(-1) || `exit code ${fetch.status}`),
    main,
    contained: main !== null && git('merge-base', '--is-ancestor', main, 'HEAD').status === 0,
  };
}
