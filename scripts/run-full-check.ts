import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';

const npm = process.env.npm_execpath;
if (!npm) throw new Error('Start the full check with npm run check.');

const mac = process.platform === 'darwin';
const command = [process.execPath, npm, 'run', 'check:steps', '--', ...process.argv.slice(2)];
if (mac) {
  // Linked worktrees share Git's directory. Keep the same file between
  // checks so two waiters cannot end up holding locks on different files.
  const gitDir = execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trimEnd();
  console.log('On macOS, one full check runs at a time across this clone’s worktrees.');
  command.unshift('/usr/bin/lockf', '-k', join(gitDir, 'papertok-full-check.lock'));
}

const [program, ...args] = command;
// Cancelling npm can signal only this launcher. On Mac, stop the whole
// group so a waiter cannot start later or a step outlive its lock.
const check = spawn(program, args, { stdio: 'inherit', detached: mac });
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    if (mac && check.pid) process.kill(-check.pid, signal);
    else check.kill(signal);
  });
}
check.once('exit', status => { process.exitCode = status ?? 1; });
