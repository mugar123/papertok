import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const eslint = resolve('node_modules/eslint/bin/eslint.js');
const tests = '**/*.test.ts';
const args = process.argv.slice(2);

// Separate processes release the first set of TypeScript projects before loading the next.
// Explicit CLI options stay in one invocation so formatters and fixes see all files.
const passes = args.length ? [['.', ...args]] : [
  // Keep searching inside directories whose names happen to end in .test.ts.
  ['.', '--ignore-pattern', tests, '--ignore-pattern', `!${tests}/`],
  [tests],
];

let status = 0;
for (const files of passes) {
  const run = spawnSync(process.execPath, [eslint, '--flag', 'unstable_native_nodejs_ts_config', ...files], { stdio: 'inherit' });
  if (run.error) throw run.error;
  if (run.status === null) throw new Error(`ESLint stopped on ${run.signal}`);
  status = Math.max(status, run.status);
}
process.exitCode = status;
