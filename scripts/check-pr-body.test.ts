import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prBodyProblems } from './check-pr-body.ts';

test('the unfilled template is rejected for all required sections', () => {
  const template = readFileSync(new URL('../.github/pull_request_template.md', import.meta.url), 'utf8');
  assert.deepEqual(prBodyProblems(template), [
    '"## Documentation" must state "Updated: <documents and changes>" or "Not needed: <reason>". See ARCHITECTURE.md for documentation owners.',
    '"## Verification" is empty. State what was actually run or done, not what was planned.',
    '"## Review" is empty. State what was actually run or done, not what was planned.',
  ]);
});

test('a description that reports checks and a reviewer passes', () => {
  const body = [
    '## Change', 'Feed pages show every paper they ask for.',
    '## Documentation', 'Updated: worker/README.md describes pagination.',
    '## Verification', '| Check or interaction | Result and evidence |', '| --- | --- |', '| `npm run check` | passed at 3562869a |',
    '## Review', 'Fresh-context reviewer subagent: no findings.',
  ].join('\n');
  assert.deepEqual(prBodyProblems(body), []);
});

test('missing sections are named', () => {
  assert.deepEqual(prBodyProblems('## What changes\nA fix.'), [
    'The description has no "## Documentation" section.',
    'The description has no "## Verification" section.',
    'The description has no "## Review" section.',
  ]);
});

test('a section ends at the next heading, so a later section cannot fill an empty one', () => {
  assert.deepEqual(prBodyProblems('## Documentation\nNot needed: only an internal name changed.\n## Verification\n\n## Review\nSamuel reviewed the Worker changes.\n## Limits\nNot deployed.'), [
    '"## Verification" is empty. State what was actually run or done, not what was planned.',
  ]);
});

test('documentation needs an explicit update or no-impact explanation in its own section', () => {
  const rest = '\n## Verification\nNode tests passed.\n## Review\nFresh context: no findings.';
  for (const documentation of [
    'Updated: ARCHITECTURE.md now describes the corpus.',
    'Not needed: an internal rename preserves the documented API.',
  ]) assert.deepEqual(prBodyProblems(`## Documentation\n${documentation}${rest}`), []);
  for (const documentation of [
    '',
    '<!-- Updated: describe changes here. -->',
    'Updated: ',
    'The docs are fine.',
    '## Other section\nNot needed: only a test changed.',
  ]) assert.equal(prBodyProblems(`## Documentation\n${documentation}${rest}`).length, 1);
});

test('a pull request that changes agent instructions, skills, subagents, hooks or settings must list an authorized decision', () => {
  const rest = '## Documentation\nNot needed: no documented behavior changes.\n## Verification\nNode tests passed.\n## Review\nFresh context: no findings.';
  const problem = (files: string) => [`"## Authorized decisions" must say what changes for agents and who authorized it: this pull request changes ${files}. See "Decisions that need authorization" in AGENTS.md.`];
  for (const decisions of ['', '## Authorized decisions\n', '## Authorized decisions\n<!-- List each decision. -->\n', '## Authorized decisions\nNone\n', '## Authorized decisions\nnone.\n', '## Authorized decisions\nN/A\n',
    '## Authorized decisions\n- None\n', '## Authorized decisions\n**None**\n', '## Authorized decisions\nNo decisions.\n', '## Authorized decisions\nNone required\n',
    '## Authorized decisions\nN/A (docs only)\n', '## Authorized decisions\nNot applicable\n', '## Authorized decisions\n-\n']) {
    assert.deepEqual(prBodyProblems(`${decisions}${rest}`, ['src/app.ts', 'worker/AGENTS.md', '.claude/settings.json']), problem('"worker/AGENTS.md", ".claude/settings.json"'), decisions);
  }
  for (const file of [
    'AGENTS.md', 'CLAUDE.md', 'src/CLAUDE.md', '.agents/skills/review/SKILL.md', '.claude/agents/reviewer.md', '.claude/skills/x/SKILL.md', '.claude/commands/x.md',
    '.claude/hooks/x.sh', '.mcp.json', 'scripts/agent-hooks.ts', '.agents/skills/x\n::notice::injected',
  ]) {
    assert.deepEqual(prBodyProblems(rest, [file]), problem(JSON.stringify(file)));
  }
  assert.deepEqual(prBodyProblems(`## Authorized decisions\nThe reviewer can no longer write to the checkout. Authorized by Samuel.\n${rest}`, ['.claude/agents/reviewer.md']), []);
  assert.deepEqual(prBodyProblems(`## Authorized decisions\n- No reviewer write access to the checkout any more. Authorized by Samuel.\n${rest}`, ['.claude/agents/reviewer.md']), []);
});

test('a pull request that changes no agent file needs no authorized decision', () => {
  const rest = '## Documentation\nNot needed: no documented behavior changes.\n## Verification\nNode tests passed.\n## Review\nFresh context: no findings.';
  assert.deepEqual(prBodyProblems(`## Authorized decisions\nNone\n${rest}`, ['src/app.ts', 'docs/agents/papercuts.md', 'scripts/agent-hooks.test.ts']), []);
  assert.deepEqual(prBodyProblems(rest, ['privacy.html', 'src/services/analytics-service.ts']), []);
  assert.deepEqual(prBodyProblems(rest), []);
});
