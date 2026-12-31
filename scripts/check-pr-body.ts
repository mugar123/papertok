// Requires documentation impact, verification and review evidence in the
// description (.github/pull_request_template.md), and an authorized decision
// when the pull request changes agent instructions, skills, subagents, hooks
// or settings. Runs from
// the base commit (.github/workflows/pr-body.yml), so a pull request cannot
// change the checker that judges it (it can edit the workflow itself).

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_PATHS } from './agent-hooks.ts';

const REQUIRED_SECTIONS = ['Documentation', 'Verification', 'Review'];

function sectionText(body: string, heading: string) {
  const lines = body.replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/);
  const start = lines.findIndex(line => line.trim().toLowerCase() === `## ${heading.toLowerCase()}`);
  if (start === -1) return null;
  const end = lines.findIndex((line, index) => index > start && /^#{1,2}\s/.test(line));
  return lines.slice(start + 1, end === -1 ? undefined : end)
    // An empty table row or the table's header and separator say nothing.
    .filter(line => !/^\s*\|[\s|:-]*\|\s*$/.test(line) && !/^\s*\|\s*Check or interaction\s*\|/.test(line))
    .join('\n')
    .trim();
}

// A section that answers with "None", "No decisions." or "N/A (docs only)"
// names no decision; neither does one with no words in it.
function namesNoDecision(text: string) {
  const answer = text.replace(/^[\s*_>#-]+/, '');
  return !/\p{L}/u.test(answer) || (answer.length < 40 && /^(none|no|n\/a|not applicable|nothing)\b/i.test(answer));
}

// `changedFiles` are the paths the pull request changes; without them the
// authorized decisions are not checked.
export function prBodyProblems(body: string, changedFiles: readonly string[] = []) {
  const agentFiles = changedFiles.filter(file => AGENT_PATHS.some(path => path.test(file)));
  const decisions = sectionText(body, 'Authorized decisions');
  const undeclared = agentFiles.length > 0 && (!decisions || namesNoDecision(decisions));
  return [...REQUIRED_SECTIONS.flatMap((heading) => {
    const text = sectionText(body, heading);
    if (text === null) return [`The description has no "## ${heading}" section.`];
    if (heading === 'Documentation') {
      if (!text || !/^(?:Updated|Not needed):[\t ]*\S/m.test(text)) {
        return ['"## Documentation" must state "Updated: <documents and changes>" or "Not needed: <reason>". See ARCHITECTURE.md for documentation owners.'];
      }
    } else if (!text) return [`"## ${heading}" is empty. State what was actually run or done, not what was planned.`];
    return [];
  }), ...(undeclared ? [`"## Authorized decisions" must say what changes for agents and who authorized it: this pull request changes ${agentFiles.map(file => JSON.stringify(file)).join(', ')}. See "Decisions that need authorization" in AGENTS.md.`] : [])];
}

type PullRequestEvent = {
  pull_request?: { body?: string | null; number?: number };
  repository?: { full_name?: string };
};

// The paths the pull request changes, each renamed file under both names, or
// why GitHub did not list them. A public repository's list needs no permission
// of the token; the token only keeps the request off the runner's shared limit.
async function changedFiles(event: PullRequestEvent) {
  const token = process.env.GITHUB_TOKEN;
  const api = process.env.GITHUB_API_URL ?? 'https://api.github.com';
  const files: string[] = [];
  // GitHub lists at most 3000 files, 100 a page.
  for (let page = 1; page <= 30; page += 1) {
    const response = await fetch(`${api}/repos/${event.repository?.full_name}/pulls/${event.pull_request?.number}/files?per_page=100&page=${page}`, {
      headers: { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const entries = await response.json() as { filename: string; previous_filename?: string }[];
    for (const { filename, previous_filename: previous } of entries) files.push(filename, ...(previous ? [previous] : []));
    if (entries.length < 100) break;
  }
  return files;
}

async function main() {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? '', 'utf8')) as PullRequestEvent;
  let files: string[] = [];
  try {
    files = await changedFiles(event);
  } catch (error) {
    // The other sections do not depend on GitHub answering, so they are still judged.
    console.log(`::warning title=Pull request description::Could not list the changed files (${error instanceof Error ? error.message : String(error)}), so "## Authorized decisions" was not checked.`);
  }
  const problems = prBodyProblems(event.pull_request?.body ?? '', files);
  // A file name is the pull request's text: a line break in one must not start a workflow command.
  for (const problem of problems) console.log(`::error title=Pull request description::${problem.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`);
  if (problems.length) process.exitCode = 1;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) await main();
