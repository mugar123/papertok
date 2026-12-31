import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const hook = join(root, 'scripts/agent-hooks.ts');

function runHook(input: object, mode: string[] = []) {
  const result = spawnSync('node', [hook, ...mode], { input: JSON.stringify(input), encoding: 'utf8' });
  return { status: result.status, output: result.stdout ? JSON.parse(result.stdout) : null, stderr: result.stderr };
}

function bash(command: string, cwd?: string, mode: string[] = []) {
  return runHook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }, mode);
}

const passes = { status: 0, output: null, stderr: '' };

function decision(command: string, cwd: string, mode: string[] = []) {
  const { output } = bash(command, cwd, mode);
  return output === null ? null : output.hookSpecificOutput.permissionDecision;
}

// A throwaway checkout with this repository's dependencies and a one-rule config.
function checkout(t: { after(fn: () => void): void }, files: Record<string, string>, missingWrangler = false) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hooks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  if (!missingWrangler) {
    symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'));
    writeFileSync(join(dir, 'worker-configuration.d.ts'), '');
  }
  writeFileSync(join(dir, '.gitignore'), 'node_modules\n');
  writeFileSync(join(dir, 'eslint.config.mjs'), "export default [{ rules: { 'no-debugger': 'error' } }]\n");
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base'], { cwd: dir });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

function gitIn(dir: string, ...args: string[]) {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: dir });
}

function stage(dir: string, files: string[]) {
  for (const name of files) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), `${name}\n`);
  }
  gitIn(dir, 'add', ...files);
}

const needAuthorization = [
  '.agents/skills/review/SKILL.md',
  '.claude/agents/reviewer.md',
  '.claude/settings.json',
  'AGENTS.md',
  'privacy.html',
  'scripts/agent-hooks.ts',
  'src/services/analytics-service.ts',
  'worker/AGENTS.md',
];

const suppressAll = ['--suppress', 'all'].join('-');

test('recording ESLint findings as suppressions is denied', () => {
  assert.equal(bash(`npx eslint . ${suppressAll}`).output.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(bash('npx eslint src --suppress-rule no-console').output.hookSpecificOutput.permissionDecision, 'deny');
});

test('an ordinary lint run, or the flag quoted inside other text, passes through', (t) => {
  assert.deepEqual(bash('npx eslint src/app.tsx'), passes);
  assert.deepEqual(bash(`git commit -m "explain why eslint ${suppressAll} is denied"`, checkout(t, {})), passes);
});

test('a commit of agent instructions, skills, subagents, hooks, settings, the privacy page or analytics asks first and names the files', (t) => {
  const dir = checkout(t, {});
  stage(dir, [...needAuthorization, 'src/app.ts']);
  const { output } = bash('git commit -m "update the harness"', dir);
  assert.equal(output.hookSpecificOutput.permissionDecision, 'ask');
  const reason: string = output.hookSpecificOutput.permissionDecisionReason;
  assert.equal(reason.split('. ')[0], `This commit includes ${needAuthorization.join(', ')}`);
  assert.match(reason, /Decisions that need authorization/);
});

test('a commit of other files, and a command that only mentions a commit, pass through', (t) => {
  const other = checkout(t, {});
  stage(other, ['src/app.ts', 'docs/AGENTS.md.txt']);
  assert.deepEqual(bash('git commit -m "change the app"', other), passes);
  const staged = checkout(t, {});
  stage(staged, ['AGENTS.md']);
  for (const command of ['git status --short', 'echo "then run git commit"', 'git log --grep "git commit -a"', "rg 'git commit' docs"]) {
    assert.deepEqual(bash(command, staged), passes, command);
  }
});

test('a commit asks for the tracked files that -a, --all or a path on the command line adds to it', (t) => {
  const dir = checkout(t, {});
  stage(dir, ['AGENTS.md', 'worker/AGENTS.md']);
  gitIn(dir, 'commit', '-qm', 'instructions');
  writeFileSync(join(dir, 'AGENTS.md'), 'changed\n');
  writeFileSync(join(dir, 'worker/AGENTS.md'), 'changed\n');
  assert.equal(decision('git commit -m "nothing staged"', dir), null);
  assert.equal(decision('git commit -am "everything tracked"', dir), 'ask');
  assert.equal(decision('git commit --all -m "everything tracked"', dir), 'ask');
  assert.equal(decision('git commit -m "one file" AGENTS.md', dir), 'ask');
  assert.equal(decision('git commit -m "from a folder" AGENTS.md', join(dir, 'worker')), 'ask');
});

test('the commit is read in the checkout it runs in, behind cd, -C, a variable or a wrapper', (t) => {
  const dir = checkout(t, {});
  stage(dir, ['.claude/settings.json']);
  const elsewhere = checkout(t, {});
  for (const command of [
    `git -C ${dir} commit -m "settings"`,
    `cd ${dir} && git commit -m "settings"`,
    `git status; cd "${dir}"\ngit -c user.name=Test commit -m "settings"`,
  ]) {
    assert.equal(decision(command, elsewhere), 'ask', command);
  }
  assert.equal(decision('GIT_AUTHOR_DATE=now git commit -m "settings"', dir), 'ask');
  assert.equal(decision('env LANG=C git commit -m "settings"', dir), 'ask');
  assert.equal(decision(`git -C ${elsewhere} commit -m "another checkout"`, dir), null);
});

test('a commit asks for what the same line stages before it, and for the commit --amend rewrites', (t) => {
  const dir = checkout(t, {});
  stage(dir, ['AGENTS.md', 'src/app.ts']);
  gitIn(dir, 'commit', '-qm', 'instructions');
  assert.equal(decision('git commit --amend --no-edit', dir), 'ask');
  gitIn(dir, 'commit', '-q', '--allow-empty', '-m', 'unrelated');
  writeFileSync(join(dir, 'AGENTS.md'), 'changed\n');
  writeFileSync(join(dir, 'src/app.ts'), 'changed\n');
  writeFileSync(join(dir, 'CLAUDE.md'), 'new\n');
  for (const command of ['git add AGENTS.md && git commit -m "instructions"', 'git add -A && git commit -m "all"', 'git add . ; git commit -m all', 'git stage CLAUDE.md\ngit commit -m new']) {
    assert.equal(decision(command, dir), 'ask', command);
  }
  assert.equal(bash('git add -A && git commit -m "all"', dir).output.hookSpecificOutput.permissionDecisionReason.split('. ')[0], 'This commit includes AGENTS.md, CLAUDE.md');
  assert.equal(decision('git rm AGENTS.md && git commit -m "remove"', dir), 'ask');
  for (const command of ['git add src/app.ts && git commit -m "the app"', 'git commit --amend --no-edit', 'git commit -m "AGENTS.md"', 'git commit -m"add things"']) {
    assert.equal(decision(command, dir), null, command);
  }
});

test('the commit is found behind a shell keyword, timeout, a full path or a comment, and asked about when it cannot be read', (t) => {
  const dir = checkout(t, {});
  stage(dir, ['AGENTS.md']);
  for (const command of [
    'if ! git diff --quiet; then git commit -m "x"; fi', '{ git commit -m "x"; }', 'timeout -k 5 30 git commit -m x', '/usr/bin/git commit -m x',
    "# don't forget the hook\ngit commit -m x",
  ]) {
    assert.equal(decision(command, dir), 'ask', command);
  }
  assert.equal(decision(`mkdir sub && cd sub && git commit -m x`, dir), 'ask');
  const scratch = join(realpathSync(tmpdir()), 'agent-hooks-not-made-yet');
  assert.equal(decision(`mkdir ${scratch} && cd ${scratch} && git init -q && git add -A && git commit -m x`, dir), null);
  const unread = bash('git commit -m x ../outside-the-checkout.txt', dir).output.hookSpecificOutput;
  assert.equal(unread.permissionDecision, 'ask');
  assert.match(unread.permissionDecisionReason, /could not read what this commit would include/);
});

test('the reviewer is denied the commands that write to the checkout', (t) => {
  const dir = realpathSync(checkout(t, {}));
  for (const command of [
    'git commit -m "fix it"', 'git push', 'git reset --hard HEAD~1', 'git checkout main', 'git restore .', 'git stash', 'git apply fix.diff',
    'git merge main', 'git rebase main', 'git cherry-pick abc123', 'git clean -fd', 'git -C . add .', 'rm -rf src', 'git status && mv a.ts b.ts',
    "sed -i '' s/a/b/ src/app.ts", 'sed --in-place s/a/b/ src/app.ts', 'echo fixed > notes.txt', 'npm test >> test.log 2>&1', 'npm test &> test.log',
    `git diff > ${dir}/review.diff`, 'git diff > "$OUT"', 'cp a.ts b.ts', 'touch notes.md', 'git diff | tee review.diff', 'npx eslint --fix src',
    'npx prettier --write .', 'git stage .', 'git branch -D main', 'git config user.name x', '/bin/rm a.ts', 'if true; then rm a.ts; fi',
    'find . -name "*.tmp" -delete', 'git ls-files | xargs rm', "perl -pi -e 's/a/b/' src/app.ts", 'cd src && git diff > out.diff',
  ]) {
    assert.equal(decision(command, dir, ['reviewer']), 'deny', command);
  }
  assert.match(bash('rm -rf src', dir, ['reviewer']).output.hookSpecificOutput.permissionDecisionReason, /rm would write to the checkout/);
});

test('the reviewer reads the change and runs the tests', (t) => {
  const dir = realpathSync(checkout(t, {}));
  const outside = join(realpathSync(tmpdir()), 'agent-hooks-review.diff');
  for (const command of [
    'git diff main...HEAD', 'git log --oneline -5', "git log --format='%an <%ae>' -3", 'git show HEAD:AGENTS.md', 'git status --short | grep -v "^??"',
    'rg "rm -rf|git push" scripts', "rg '=>' src", "sed -n '1,20p' src/app.ts", 'node --test scripts/agent-hooks.test.ts 2>&1',
    'npm test > /dev/null 2>&1', `git diff > ${outside}`, `cd ${dirname(outside)} && git diff > review.diff`, 'git stash list', 'git apply --check fix.diff',
    'git branch --show-current', 'git config --get user.name', `cp src/app.ts ${outside}`, `rm ${outside}`, `git -C ${dirname(outside)} init scratch`,
    `mkdir -p ${outside}.d && cd ${outside}.d && git init -q && git commit --allow-empty -m x`,
    'cat <<EOF\nrm is mentioned here\nEOF', "node - <<'EOF'\nconsole.log(1 > 0 ? 'rm' : 'mv')\nEOF",
  ]) {
    assert.deepEqual(bash(command, dir, ['reviewer']), passes, command);
  }
});

test('a stop with a lint error in a changed file is sent back with the findings', (t) => {
  const dir = checkout(t, { 'changed.js': 'debugger\n' });
  const { status, stderr } = runHook({ hook_event_name: 'Stop', cwd: dir });
  assert.equal(status, 2);
  assert.match(stderr, /changed\.js[\s\S]*no-debugger/);
});

test('a stop reports a failure to generate Worker types', (t) => {
  const dir = checkout(t, { 'changed.js': 'export const answer = 42\n' }, true);
  const { status, stderr } = runHook({ hook_event_name: 'Stop', cwd: dir });
  assert.equal(status, 2);
  assert.match(stderr, /Wrangler could not generate Worker types/);
  assert.match(stderr, /npm ci/);
});

test('a stop with clean changes, or one already answering a block, is let through', (t) => {
  const clean = checkout(t, { 'changed.js': 'export const answer = 42\n' });
  assert.equal(runHook({ hook_event_name: 'Stop', cwd: clean }).status, 0);
  const failing = checkout(t, { 'changed.js': 'debugger\n' });
  assert.equal(runHook({ hook_event_name: 'Stop', cwd: failing, stop_hook_active: true }).status, 0);
});
