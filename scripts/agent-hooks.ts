// Claude Code hooks for this repository (.claude/settings.json).
//
// PreToolUse stops an agent from recording ESLint findings as suppressions,
// which AGENTS.md says it must repair instead, and asks the person before a
// `git commit` that includes a change AGENTS.md lists under "Decisions that
// need authorization" and a path can identify. Stop runs ESLint on the files
// changed on the branch and in the working tree, and sends the findings back
// before the agent can finish. Edits to the files that define the checks are
// gated by `permissions.ask` in the same settings file.
//
// Called with `reviewer` (.claude/agents/reviewer.md), PreToolUse instead
// denies the Bash commands that would change the checkout the reviewer reads.
// Both checks read the command as words; they catch the habitual forms, not a
// command built to get past them.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type HookInput = {
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: { command?: string };
  stop_hook_active?: boolean;
  cwd?: string;
};

// An eslint command (not text that mentions one) that records findings
// instead of reporting them.
const SUPPRESSION = /(^|[;&|]\s*)(npx\s+(-\S+\s+)*)?eslint\b[^\n;&|]*\s--suppress-(all|rule)\b/;
const LINTED = /\.(ts|tsx|js|jsx|mjs|css)$/;

function git(root: string, ...args: string[]) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

// The checkout the session works in. CLAUDE_PROJECT_DIR stays on the main
// checkout when a session enters a worktree; the input's cwd follows it.
function checkoutRoot(input: HookInput) {
  const cwd = input.cwd || process.cwd();
  try {
    return git(cwd, 'rev-parse', '--show-toplevel');
  } catch {
    return process.env.CLAUDE_PROJECT_DIR || cwd;
  }
}

function changedFiles(root: string) {
  let base = 'HEAD';
  try {
    base = git(root, 'merge-base', 'HEAD', 'origin/main');
  } catch {
    // No origin/main (a fresh clone of a fork, say): the working tree alone.
  }
  const names = [
    ...git(root, 'diff', '--name-only', base).split('\n'),
    ...git(root, 'ls-files', '--others', '--exclude-standard').split('\n'),
  ];
  return [...new Set(names)].filter(path => LINTED.test(path) && existsSync(resolve(root, path)));
}

function stopCheck(input: HookInput) {
  // The agent is already answering a previous block; let it stop.
  if (input.stop_hook_active) return 0;
  const root = checkoutRoot(input);
  const files = changedFiles(root);
  if (files.length === 0) return 0;
  if (!existsSync(resolve(root, 'worker-configuration.d.ts'))) {
    const types = spawnSync(process.execPath, [resolve(root, 'node_modules/wrangler/bin/wrangler.js'), 'types'], {
      cwd: root,
      encoding: 'utf8',
    });
    if (types.status !== 0 || types.error) {
      const reason = types.error?.message ?? (types.status === null ? `signal ${types.signal}` : `exit code ${types.status}`);
      process.stderr.write(`Wrangler could not generate Worker types (${reason}). Run \`npm ci\` and retry.\n${types.stdout ?? ''}${types.stderr ?? ''}`);
      return 2;
    }
  }
  const lint = spawnSync(process.execPath, [
    resolve(root, 'node_modules/eslint/bin/eslint.js'),
    '--flag', 'unstable_native_nodejs_ts_config', '--no-warn-ignored', ...files,
  ], {
    cwd: root,
    encoding: 'utf8',
  });
  if (lint.status === 0) return 0;
  if (lint.status === null || lint.error) {
    process.stderr.write(`The lint check could not run (${lint.error?.message ?? `signal ${lint.signal}`}). Run \`npm ci\` and \`npm run lint\`.\n`);
    return 2;
  }
  process.stderr.write(`ESLint reports problems in the files changed on this branch. Fix them at their cause:\n${lint.stdout}${lint.stderr}`);
  return 2;
}

// Agent instructions, skills, subagents, commands, hooks, settings and MCP
// servers: any change to them needs the person's authorization
// (scripts/check-pr-body.ts reads this list too).
export const AGENT_PATHS = [
  /(^|\/)(AGENTS|CLAUDE)\.md$/,
  /^\.agents\/skills\//,
  /^\.claude\/(agents|skills|commands|hooks)\//,
  /^\.claude\/settings\.json$/,
  /^\.mcp\.json$/,
  /^scripts\/agent-hooks\.ts$/,
];

// Paths whose change may need that authorization before it is committed: the
// privacy page and the analytics switch change for other reasons as well.
const NEEDS_AUTHORIZATION = [...AGENT_PATHS, /^privacy\.html$/, /^src\/services\/analytics-service\.ts$/];

type Segment = { words: string[]; redirects: string[] };

// The simple commands of a shell line, as words with their quotes removed,
// and the files each one redirects its output to. Text inside quotes is an
// argument, so a message that mentions a command is not read as one; neither
// is a comment or the body of a here-document.
function shellSegments(command: string) {
  const segments: Segment[] = [];
  let segment: Segment = { words: [], redirects: [] };
  let word: string | null = null;
  let redirect = false;
  // The words that end the here-documents opened on the current line.
  let hereEnds: string[] = [];
  const endWord = () => {
    if (word === null) return;
    const here = /^<<-?([^<].*)$/.exec(word);
    if (here?.[1]) hereEnds.push(here[1]);
    else if (segment.words.at(-1) === '<<' || segment.words.at(-1) === '<<-') hereEnds.push(word);
    (redirect ? segment.redirects : segment.words).push(word);
    word = null;
    redirect = false;
  };
  const endSegment = () => {
    endWord();
    redirect = false;
    if (segment.words.length > 0 || segment.redirects.length > 0) segments.push(segment);
    segment = { words: [], redirects: [] };
  };
  for (let i = 0; i < command.length; i += 1) {
    const char = command.charAt(i);
    if (char === '#' && word === null) {
      const end = command.indexOf('\n', i);
      i = (end === -1 ? command.length : end) - 1;
    } else if (char === "'") {
      const close = command.indexOf(char, i + 1);
      const end = close === -1 ? command.length : close;
      word = (word ?? '') + command.slice(i + 1, end);
      i = end;
    } else if (char === '"') {
      word ??= '';
      for (i += 1; i < command.length && command.charAt(i) !== '"'; i += 1) {
        if (command.charAt(i) === '\\') i += 1;
        word += command.charAt(i);
      }
    } else if (char === '\\') {
      word = (word ?? '') + command.charAt(i + 1);
      i += 1;
    } else if (char === '>') {
      // `2>&1` and `>&2` copy a descriptor; `>(...)` starts a command.
      const copy = /^>&(\d|-)/.test(command.slice(i));
      if (word !== null && !/^\d+$/.test(word) && word !== '&') endWord();
      word = null;
      while ('>|&'.includes(command.charAt(i + 1)) && command.charAt(i + 1) !== '') i += 1;
      if (copy) i += 1;
      else if (command.charAt(i + 1) !== '(') redirect = true;
    } else if (char === '\n') {
      endSegment();
      for (const end of hereEnds) {
        const body = new RegExp(`^\\t*${end.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm').exec(command.slice(i + 1));
        i = body ? i + 1 + body.index + body[0].length : command.length;
      }
      hereEnds = [];
    } else if (/\s/.test(char)) {
      endWord();
    } else if (';|()`'.includes(char) || (char === '&' && command.charAt(i + 1) !== '>')) {
      endSegment();
    } else {
      word = (word ?? '') + char;
    }
  }
  endSegment();
  return segments;
}

// The session's directory as git names it, so that paths compare with the
// checkout's root.
function sessionDir(input: HookInput) {
  const cwd = input.cwd || process.cwd();
  try {
    return realpathSync.native(cwd);
  } catch {
    return cwd;
  }
}

function expandHome(path: string) {
  return path === '~' || path.startsWith('~/') ? resolve(homedir(), path.slice(2)) : path;
}

// Where a `cd` or git's `-C` leads from a directory. A path the shell still
// has to expand leaves it as it was; one that does not exist yet is taken as
// written, because the same line may create it.
function moved(dir: string, path: string) {
  return /[$`]/.test(path) ? dir : resolve(dir, expandHome(path));
}

// Words that come before a command without being it: the wrappers that run it
// and the shell's own keywords.
const BEFORE_COMMAND = new Set(['env', 'command', 'sudo', 'time', 'nohup', 'exec', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{']);

// A command's words without its variable assignments and what comes before
// it, named without the directory it was called from (`/bin/rm` is `rm`).
function commandWords(words: string[]) {
  let at = 0;
  for (; at < words.length; at += 1) {
    const word = words[at] ?? '';
    if (/^\w+=/.test(word) || BEFORE_COMMAND.has(word)) continue;
    if (word !== 'timeout') break;
    // `timeout -k 5 30 git …`: the options and the duration are timeout's.
    while (/^(-|\d)/.test(words[at + 1] ?? '')) at += 1;
  }
  const rest = words.slice(at);
  if (rest[0]?.includes('/')) rest[0] = basename(rest[0]);
  return rest;
}

type Command = { dir: string; words: string[]; redirects: string[] };

// The commands of a shell line and the directory each one runs in, which an
// earlier `cd` moves away from the session's.
function commands(command: string, cwd: string) {
  const list: Command[] = [];
  let dir = cwd;
  for (const { words, redirects } of shellSegments(command)) {
    const rest = commandWords(words);
    if (rest[0] === 'cd' && rest[1]) dir = moved(dir, rest[1]);
    list.push({ dir, words: rest, redirects });
  }
  return list;
}

type GitCall = { dir: string; subcommand: string; args: string[] };

// git's own options that take a value in the next word.
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env']);

// A git command and the directory it runs in, which git's own `-C` moves.
function gitCall({ dir, words }: Command): GitCall | null {
  if (words[0] !== 'git') return null;
  let at = 1;
  let gitDir = dir;
  while (words[at]?.startsWith('-')) {
    const option = words[at] ?? '';
    if (option === '-C') gitDir = moved(gitDir, words[at + 1] ?? '');
    at += GIT_VALUE_OPTIONS.has(option) ? 2 : 1;
  }
  const subcommand = words[at];
  return subcommand ? { dir: gitDir, subcommand, args: words.slice(at + 1) } : null;
}

function lines(output: string) {
  return output.split('\n').filter(Boolean);
}

// The checkout a git command would run in, read from the nearest directory
// that exists; null outside one, where git refuses a commit itself.
function workTree(dir: string) {
  let at = dir;
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  try {
    return git(at, 'rev-parse', '--is-inside-work-tree') === 'true' ? at : null;
  } catch {
    return null;
  }
}

function pathArguments(args: string[]) {
  return args.filter(arg => arg !== '' && !arg.startsWith('-'));
}

// `git commit` options whose value is the next word: a message or a commit, not a path.
const COMMIT_VALUE_OPTIONS = new Set([
  '--message', '--file', '--reuse-message', '--reedit-message', '--author', '--date', '--fixup', '--squash', '--template', '--cleanup', '--trailer',
]);

// What a commit would record: the index, the tracked files `-a` adds to it,
// the files named on the command line, the commit `--amend` rewrites, and
// what the same line stages first. The hook runs before the line does, so a
// `git add` in it has not reached the index yet.
function committedFiles(commit: GitCall, earlier: GitCall[]) {
  const dir = workTree(commit.dir);
  if (dir === null) return [];
  const { args } = commit;
  const names = lines(git(dir, 'diff', '--cached', '--name-only', '--no-renames'));
  for (const call of earlier) {
    const from = workTree(call.dir);
    if (from === null) continue;
    const paths = pathArguments(call.args);
    const scope = ['--', ...(paths.length > 0 ? paths : [':/'])];
    if (call.subcommand === 'add' || call.subcommand === 'stage') {
      names.push(...lines(git(from, 'diff', '--name-only', '--no-renames', ...scope)));
      names.push(...lines(git(from, 'ls-files', '--others', '--exclude-standard', '--full-name', ...scope)));
    } else if (call.subcommand === 'rm' || call.subcommand === 'mv') {
      names.push(...lines(git(from, 'ls-files', '--full-name', ...scope)));
    }
  }
  const named: string[] = [];
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] ?? '';
    // `-m`, `-F`, `-C`, `-c` and `-t` end a group of short options and take the next word.
    if (COMMIT_VALUE_OPTIONS.has(arg) || /^-[a-zA-Z]*[mFCct]$/.test(arg)) at += 1;
    else if (!arg.startsWith('-') && arg !== '') named.push(arg);
    if (arg === '--all' || /^-[a-ln-zA-Z]*a/.test(arg)) names.push(...lines(git(dir, 'diff', '--name-only', '--no-renames')));
    if (arg === '--amend') names.push(...lines(git(dir, 'diff-tree', '--no-commit-id', '--name-only', '--no-renames', '-r', 'HEAD')));
  }
  if (named.length > 0) names.push(...lines(git(dir, 'diff', '--name-only', '--no-renames', 'HEAD', '--', ...named)));
  return [...new Set(names)];
}

const AUTHORIZATION = 'AGENTS.md ("Decisions that need authorization") requires the person\'s named authorization for a change to agent instructions, skills, subagents, hooks or settings, or to what analytics and the privacy page say, as the last step before committing it.';

function commitDecision(command: string, cwd: string) {
  const files = new Set<string>();
  const calls = commands(command, cwd).flatMap(item => gitCall(item) ?? []);
  for (const [at, call] of calls.entries()) {
    if (call.subcommand !== 'commit') continue;
    let names: string[];
    try {
      names = committedFiles(call, calls.slice(0, at));
    } catch {
      // The guard only asks, so what it cannot read is asked about as well.
      return { decision: 'ask', reason: `The hook could not read what this commit would include. ${AUTHORIZATION}` };
    }
    for (const name of names) if (NEEDS_AUTHORIZATION.some(path => path.test(name))) files.add(name);
  }
  if (files.size === 0) return null;
  return { decision: 'ask', reason: `This commit includes ${[...files].sort().join(', ')}. ${AUTHORIZATION}` };
}

export function preToolUseDecision(input: HookInput) {
  const command = input.tool_input?.command;
  if (input.tool_name !== 'Bash' || !command) return null;
  if (SUPPRESSION.test(command)) return { decision: 'deny', reason: 'ESLint findings are fixed, not recorded as suppressions (AGENTS.md).' };
  return commitDecision(command, sessionDir(input));
}

// git subcommands that change the working tree, the index, a branch, the
// configuration or the remote.
const GIT_WRITES = new Set([
  'add', 'am', 'apply', 'branch', 'checkout', 'checkout-index', 'cherry-pick', 'clean', 'commit', 'config', 'merge', 'mv', 'pull', 'push', 'rebase', 'reset',
  'restore', 'revert', 'rm', 'stage', 'stash', 'switch', 'tag', 'update-ref', 'worktree',
]);

// The forms of those subcommands that only read.
function gitReads({ subcommand, args }: GitCall) {
  if (subcommand === 'stash') return args[0] === 'list' || args[0] === 'show';
  if (subcommand === 'worktree') return args[0] === 'list';
  if (subcommand === 'apply') return args.includes('--check') || args.includes('--stat');
  if (subcommand === 'config') return args.some(arg => /^(--get(-all|-regexp)?|--list|-l|get|list)$/.test(arg));
  if (subcommand === 'branch' || subcommand === 'tag') return !args.some(arg => /^(-[dDmMcCf]|--delete|--move|--copy|--force)$/.test(arg));
  return false;
}

// Commands that create, change or remove the files they name.
const FILE_WRITES = new Set(['rm', 'rmdir', 'mv', 'cp', 'touch', 'mkdir', 'ln', 'chmod', 'truncate', 'tee', 'patch', 'install', 'dd']);
const DEVICES = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty']);

// The paths one of those commands writes to.
function writeTargets(words: string[]) {
  const named = pathArguments(words.slice(1));
  if (words[0] === 'cp' || words[0] === 'ln' || words[0] === 'install') return named.slice(-1);
  if (words[0] === 'chmod') return named.slice(1);
  if (words[0] === 'dd') return named.filter(arg => arg.startsWith('of=')).map(arg => arg.slice(3));
  if (words[0] === 'patch') return ['.'];
  return named;
}

function insideCheckout(root: string, path: string) {
  const fromRoot = relative(root, path);
  return !fromRoot.startsWith('..') && !isAbsolute(fromRoot);
}

// The reviewer may build a scratch repository or keep notes outside the
// checkout; what is denied is a write to the checkout it reads. Programs that
// write from their own code (`node -e`, `python3 -c`) are not seen.
function reviewerProblem(command: string, root: string, cwd: string) {
  for (const item of commands(command, cwd)) {
    const { dir, words, redirects } = item;
    const name = words[0] ?? '';
    // A path the shell still has to expand could point anywhere.
    const inCheckout = (path: string) => /[$`*?]/.test(path) || insideCheckout(root, resolve(dir, expandHome(path)));
    const call = gitCall(item);
    if (call && GIT_WRITES.has(call.subcommand) && !gitReads(call) && inCheckout(call.dir)) return `git ${call.subcommand}`;
    if (FILE_WRITES.has(name) && writeTargets(words).some(inCheckout)) return name;
    if (name === 'sed' && words.some(arg => arg.startsWith('--in-place') || /^-[a-zA-Z]*i/.test(arg))) return 'sed -i';
    if (name === 'perl' && words.some(arg => /^-[a-zA-Z]*i/.test(arg))) return 'perl -i';
    if (inCheckout('.')) {
      const fixer = words.find(arg => arg === '--fix' || arg === '--write');
      if (fixer) return `${name} ${fixer}`;
      if ((name === 'find' || name === 'xargs') && words.some(arg => arg === '-delete' || FILE_WRITES.has(arg))) return `${name} with a command that removes or changes files`;
    }
    const target = redirects.find(path => !DEVICES.has(path) && inCheckout(path));
    if (target) return `a redirection to ${target}`;
  }
  return null;
}

function reviewerDecision(input: HookInput) {
  const command = input.tool_input?.command;
  if (input.tool_name !== 'Bash' || !command) return null;
  const problem = reviewerProblem(command, checkoutRoot(input), sessionDir(input));
  if (!problem) return null;
  return { decision: 'deny', reason: `The reviewer reads the change and does not edit it: ${problem} would write to the checkout. Report the finding instead.` };
}

function main() {
  const input = JSON.parse(readFileSync(0, 'utf8') || '{}') as HookInput;
  if (input.hook_event_name === 'Stop') {
    process.exitCode = stopCheck(input);
    return;
  }
  const decision = process.argv[2] === 'reviewer' ? reviewerDecision(input) : preToolUseDecision(input);
  if (!decision) return;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision.decision,
      permissionDecisionReason: decision.reason,
    },
  }));
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) main();
