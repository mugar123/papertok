import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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

const completeBody = '## Documentation\nNot needed: example.\n## Verification\nNode tests passed.\n## Review\nFresh-context review complete.';

test('a rules change with no Firestore release step is rejected, as in #535', () => {
  assert.deepEqual(prBodyProblems(`${completeBody}\n## Production\nVercel deploys the web on merge.`, [
    'firestore.rules', 'src/context/auth-context.tsx',
  ]), [
    'Changes to firestore.rules require this line in "## Production": Deploy Firestore rules before the web merge.',
  ]);
});

test('each changed Firestore file needs its own deployment statement in Production', () => {
  const rules = '- Deploy Firestore rules before the web merge.';
  const indexes = '- Deploy Firestore indexes before the web merge.';
  const files = ['firestore.rules', 'firestore.indexes.json'];
  assert.deepEqual(prBodyProblems(`${completeBody}\n## Production\n${rules}\n${indexes}`, files), []);
  assert.deepEqual(prBodyProblems(`${completeBody}\n## Production\n${rules}\n<!-- ${indexes} -->\n## Notes\n${indexes}`, files), [
    'Changes to firestore.indexes.json require this line in "## Production": Deploy Firestore indexes before the web merge.',
  ]);
  assert.equal(prBodyProblems(`${completeBody}\n## Production\n  ## Notes\n${rules}`, [files[0]]).length, 1);
  assert.equal(prBodyProblems(`${completeBody}\n## Production\n\n    ${rules}`, [files[0]]).length, 1);
  assert.deepEqual(prBodyProblems(`${completeBody}\n## Production\nDeploy Firestore indexes after the web merge.`, [files[1]]), [
    'Changes to firestore.indexes.json require this line in "## Production": Deploy Firestore indexes before the web merge.',
  ]);
  assert.deepEqual(prBodyProblems(completeBody, ['tests/firestore.rules.test.ts']), []);
});

test('a deployment statement inside a Markdown example does not satisfy the gate', () => {
  const body = `${completeBody}\n\`\`\`markdown\n## Production\nDeploy Firestore rules before the web merge.\n\`\`\``;
  assert.deepEqual(prBodyProblems(body, ['firestore.rules']), [
    'Changes to firestore.rules require this line in "## Production": Deploy Firestore rules before the web merge.',
  ]);
});

test('the workflow entry point detects a rename away from firestore.rules', () => {
  const directory = mkdtempSync(join(tmpdir(), 'papertok-pr-body-'));
  const event = join(directory, 'event.json');
  const files = join(directory, 'files.json');
  try {
    writeFileSync(event, JSON.stringify({ pull_request: { body: completeBody } }));
    writeFileSync(files, JSON.stringify([[{ filename: 'renamed.rules', previous_filename: 'firestore.rules' }]]));
    const script = fileURLToPath(new URL('./check-pr-body.ts', import.meta.url));
    const result = spawnSync(process.execPath, [script, files], {
      encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_PATH: event },
    });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Changes to firestore\.rules require this line/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a fenced example opened on a list item line does not hide the sections after it', () => {
  const example = '- Example of a Firestore PR:\n- ```markdown\n  ## Production\n  Deploy Firestore rules before the web merge.\n  ```';
  assert.deepEqual(prBodyProblems(`## Change\n${example}\n${completeBody}`), []);
  assert.deepEqual(prBodyProblems(`## Change\n${example}\n${completeBody}`, ['firestore.rules']), [
    'Changes to firestore.rules require this line in "## Production": Deploy Firestore rules before the web merge.',
  ]);
  const ordered = '1. Run:\n2. ```sh\n   ## Production\n   ```';
  assert.deepEqual(prBodyProblems(`## Change\n${ordered}\n${completeBody}`), []);
});

test('a list item fence ends with its item, as GitHub renders it', () => {
  // The unindented heading ends the list item, and the fence with it.
  const body = `## Change\n- \`\`\`markdown\n  Example.\n${completeBody}`;
  assert.deepEqual(prBodyProblems(body), []);
  const nested = '- Steps:\n  - ```sh\n    ## Review\n    ```\n  - Done.';
  assert.deepEqual(prBodyProblems(`## Change\n${nested}\n${completeBody}`), []);
});

test('a fenced block is section content, but not a deploy statement', () => {
  const verification = '## Verification\n```\nnode --test scripts/check-pr-body.test.ts: 14 passed\n```';
  assert.deepEqual(prBodyProblems(`## Documentation\nNot needed: example.\n${verification}\n## Review\nDone.`), []);
  const production = '## Production\n- Example:\n  ```\n  Deploy Firestore rules before the web merge.\n  ```';
  assert.equal(prBodyProblems(`${completeBody}\n${production}`, ['firestore.rules']).length, 1);
  const listFence = '## Production\n- ```\n  Deploy Firestore rules before the web merge.\n  ```';
  assert.equal(prBodyProblems(`${completeBody}\n${listFence}`, ['firestore.rules']).length, 1);
});

test('a thematic break is not a list item, so the fence after it starts at the margin', () => {
  for (const rule of ['- - -', '* * *']) {
    const example = `${rule}\n  \`\`\`markdown\n## Production\nDeploy Firestore rules before the web merge.\n  \`\`\``;
    assert.equal(prBodyProblems(`${completeBody}\n${example}`, ['firestore.rules']).length, 1, rule);
  }
});

test('a list item whose marker ends the line keeps its fence inside the item', () => {
  const body = `## Change\n-\n  \`\`\`markdown\n  Example.\n${completeBody}`;
  assert.deepEqual(prBodyProblems(body), []);
});

test('a deploy statement counts under any list marker', () => {
  for (const marker of ['-', '*', '+', '1.', '2)']) {
    const production = `## Production\n${marker} Deploy Firestore rules before the web merge.`;
    assert.deepEqual(prBodyProblems(`${completeBody}\n${production}`, ['firestore.rules']), [], marker);
  }
});

test('a bare marker under paragraph text underlines a heading, so the fence after it starts at the margin', () => {
  const example = 'Example\n-\n  ```markdown\n## Production\nDeploy Firestore rules before the web merge.\n  ```';
  assert.equal(prBodyProblems(`${completeBody}\n${example}`, ['firestore.rules']).length, 1);
  // After a blank line, the bare marker opens an empty item.
  assert.deepEqual(prBodyProblems(`## Change\nText.\n\n-\n  \`\`\`markdown\n  Example.\n${completeBody}`), []);
  assert.deepEqual(prBodyProblems(`## Change\n- First.\n\n-\n  \`\`\`markdown\n  Example.\n${completeBody}`), []);
  // A bare marker at the margin closes the item above and starts its sibling.
  assert.deepEqual(prBodyProblems(`## Change\n- First.\n-\n  \`\`\`markdown\n  Example.\n${completeBody}`), []);
  assert.deepEqual(prBodyProblems(`## Change\n1. First.\n2.\n   \`\`\`md\n   Example.\n${completeBody}`), []);
  // Under paragraph text in the same item, it underlines a heading.
  const nested = '- Item\n  Example\n  -\n    ```markdown\n  ## Production\n  Deploy Firestore rules before the web merge.\n    ```';
  assert.equal(prBodyProblems(`${completeBody}\n${nested}`, ['firestore.rules']).length, 1);
});

test('a Documentation line indented up to 3 spaces is paragraph text, as on main', () => {
  for (const indent of [' ', '  ', '   ']) {
    const body = `## Documentation\n${indent}Updated: README.\n## Verification\nRan tests.\n## Review\nReviewed.`;
    assert.deepEqual(prBodyProblems(body), [], JSON.stringify(indent));
  }
});

test('only paragraph text continues a list item lazily, so a fence after other blocks starts at the margin', () => {
  // A thematic break, a heading or a fence closes the item it is indented less than.
  for (const before of ['- Adds X.\n---', '- # Title\ntext', '- ```md\n  x\n  ```\ntext']) {
    const body = `## Change\n${before}\n  \`\`\`md\n  Example.\n\`\`\`\n${completeBody}`;
    assert.deepEqual(prBodyProblems(body), [], before);
  }
  assert.deepEqual(prBodyProblems(`## Change\n- Item\ncontinued\n  \`\`\`md\n  ## Review\n  \`\`\`\n${completeBody}`), []);
});

test('under paragraph text, only an ordered list that starts at 1 opens a list item', () => {
  // `2)` continues the paragraph, so the next fence starts at the margin and holds the deploy line.
  const deploy = 'Deploy Firestore rules before the web merge.';
  const example = (marker: string) => `## Production\nExample:\n${marker} \`\`\`md\n   \`\`\`\n   ${deploy}\n   \`\`\``;
  assert.equal(prBodyProblems(`${completeBody}\n${example('2)')}`, ['firestore.rules']).length, 1);
  assert.deepEqual(prBodyProblems(`${completeBody}\n${example('1)')}`, ['firestore.rules']), []);
  assert.deepEqual(prBodyProblems(`${completeBody}\n## Production\nExample:\n\n2) \`\`\`md\n   \`\`\`\n   ${deploy}`, ['firestore.rules']), []);
  // An indented code line is not paragraph text, so `2)` after it opens an item and its fence.
  const afterCode = `## Production\n    npm run check\n2) \`\`\`md\n   ${deploy}\n   \`\`\``;
  assert.equal(prBodyProblems(`${completeBody}\n${afterCode}`, ['firestore.rules']).length, 1);
});

test('an empty list item ends at a blank line, so the fence after it starts at the margin', () => {
  for (const marker of ['1.', '-']) {
    const indent = ' '.repeat(marker.length + 1);
    const body = `## Change\n${marker}\n\n${indent}\`\`\`md\n${indent}Example.\n\`\`\`\n${completeBody}`;
    assert.deepEqual(prBodyProblems(body), [], marker);
  }
  // Under paragraph text, an empty item cannot start, so the line continues the paragraph.
  const example = (marker: string) => `${completeBody}\n## Change\nText\n${marker}\n   \`\`\`md\n## Production\nDeploy Firestore rules before the web merge.\n   \`\`\``;
  for (const marker of ['*', '1.']) assert.equal(prBodyProblems(example(marker), ['firestore.rules']).length, 1, marker);
});

test('a heading underline in a list item ends the paragraph, so the next line closes the item', () => {
  for (const underline of ['===', '-']) {
    const example = `## Production\n- Item\n  Example\n  ${underline}\nlazy\n  \`\`\`md\nDeploy Firestore rules before the web merge.\n  \`\`\``;
    assert.equal(prBodyProblems(`${completeBody}\n${example}`, ['firestore.rules']).length, 1, underline);
  }
});

test('block quote text is not paragraph text, so a deploy line after a quote cannot leave a fence', () => {
  const deploy = 'Deploy Firestore rules before the web merge.';
  for (const quote of ['> ```\n  > code', '> quote\n  > ===', '> quote\n  > -', '>\n  >     code']) {
    const example = `## Production\n- Item\n  ${quote}\nlazy\n  \`\`\`md\n${deploy}\n  \`\`\``;
    assert.equal(prBodyProblems(`${completeBody}\n${example}`, ['firestore.rules']).length, 1, quote);
  }
  // A list marker after a quote's lazy line opens an item: the quote's paragraph is not in its container.
  const ordered = `## Production\n> quote\nlazy\n2) \`\`\`md\n   ${deploy}\n   \`\`\``;
  assert.equal(prBodyProblems(`${completeBody}\n${ordered}`, ['firestore.rules']).length, 1);
  for (const marker of ['2) ```md\n   x\n   ```', '-\n  ```md\n  x']) {
    assert.deepEqual(prBodyProblems(`## Change\n> quote\n${marker}\n${completeBody}`), [], marker);
  }
});

test('a line after a quote that ends in code or a blank starts a paragraph, so a bare marker under it underlines a heading', () => {
  const deploy = 'Deploy Firestore rules before the web merge.';
  for (const example of [
    `> \`\`\`\n> x\n> \`\`\`\ntext\n-\n  \`\`\`md\n${deploy}\n  \`\`\``,
    `>\ntext\n-\n  \`\`\`md\n${deploy}\n  \`\`\``,
    `>     code\n  ===\ntext\n-\n  ---\n  \`\`\`\n- ${deploy}`,
    `   1. item\n> -\n  ===\n1.\n   \`\`\`md\n  - ${deploy}`,
    // A nested quote continues lazily; a lazy line is not block syntax; a quote in another item is a new quote.
    `> > quote\nlazy\n2) \`\`\`md\n   ${deploy}\n   \`\`\``,
    `> a\n===\ntext\n2) \`\`\`md\n   ${deploy}\n   \`\`\``,
    `- > \`\`\`\n> b\ntext\n2) \`\`\`md\n   ${deploy}\n   \`\`\``,
  ]) {
    assert.equal(prBodyProblems(`${completeBody}\n## Production\nNo setup.\n${example}`, ['firestore.rules']).length, 1, example);
  }
});

test('text after a quote in a list item continues the quote lazily, so the item stays open', () => {
  const deploy = 'Deploy Firestore rules before the web merge.';
  for (const example of [
    `- Item\n  > quote\nlazy\n2) \`\`\`md\n   ${deploy}\n   \`\`\``,
    `- Item\n  > quote\nlazy\n2) \`\`\`md\n   - ${deploy}`,
    `- > a\nlazy\n  \`\`\`md\ntext\n===\n  \`\`\`\n   ${deploy}`,
  ]) {
    assert.equal(prBodyProblems(`${completeBody}\n## Production\nNo setup.\n${example}`, ['firestore.rules']).length, 1, example);
  }
  // The item's fence ends at the margin fence, which opens a fence that hides the sections.
  assert.equal(prBodyProblems(`## Change\n- Item\n  > quote\nlazy\n  \`\`\`md\n\`\`\`\n${completeBody}`).length, 3);
  // A line indented less than the item ends the item's fence.
  const visible = `## Production\n- Item\n  > quote\nlazy\n  \`\`\`md\n  x\n${deploy}`;
  assert.deepEqual(prBodyProblems(`${completeBody}\n${visible}`, ['firestore.rules']), []);
});

test('more than 32 nested quotes, or more than 32 list markers on one line, make the rest of the body count as code', () => {
  const deploy = 'Deploy Firestore rules before the web merge.';
  const quote = '> '.repeat(33);
  const example = `${quote}\`\`\`\n${quote}x\n${quote}\`\`\`\ntext\n-\n  \`\`\`md\n${deploy}\n  \`\`\``;
  assert.equal(prBodyProblems(`${completeBody}\n## Production\nNo setup.\n${example}`, ['firestore.rules']).length, 1);
  assert.equal(prBodyProblems(`## Change\n${'- '.repeat(33)}x\n${completeBody}`).length, 3);
});

test('a line indented 4 spaces past the item it reaches starts no block, so it continues the paragraph lazily', () => {
  const deploy = 'Deploy Firestore rules before the web merge.';
  for (const example of [
    `> quote\n     \`\`\`md\nlazy\n2) \`\`\`md\n   ${deploy}\n   \`\`\``,
    `> quote\n    - lazy\ntext\n2) \`\`\`md\n   ${deploy}\n   \`\`\``,
    `   - Item\n    \`\`\`md\n2) \`\`\`md\n   ${deploy}\n   \`\`\``,
    `   - Item\n    - lazy\n2) \`\`\`md\n   ${deploy}\n   \`\`\``,
  ]) {
    assert.equal(prBodyProblems(`${completeBody}\n## Production\nNo setup.\n${example}`, ['firestore.rules']).length, 1, example);
  }
  // Indented to a nested item's text, the fence is in that item, and the deploy line after it is text.
  assert.deepEqual(prBodyProblems(`${completeBody}\n## Production\n- a\n  - b\n    \`\`\`md\n${deploy}`, ['firestore.rules']), []);
});

test('a backtick line with a backtick in its info string opens no fence, so it continues the text before it', () => {
  const deploy = 'Deploy Firestore rules before the web merge.';
  for (const example of [
    `> quote\n\`\`\` a\`b\n2) \`\`\`md\n   ${deploy}\n   \`\`\``,
    `- Item\n\`\`\` a\`b\n2) \`\`\`md\n   ${deploy}\n   \`\`\``,
  ]) {
    assert.equal(prBodyProblems(`${completeBody}\n## Production\nNo setup.\n${example}`, ['firestore.rules']).length, 1, example);
  }
});

test('a list marker followed by 5 spaces opens an item, whose text starts one space after the marker', () => {
  const deploy = 'Deploy Firestore rules before the web merge.';
  for (const example of [
    `> quote\n1.     x\n2) \`\`\`md\n   ${deploy}\n   \`\`\``,
    `1.     x\n2) \`\`\`md\n   ${deploy}\n   \`\`\``,
  ]) {
    assert.equal(prBodyProblems(`${completeBody}\n## Production\nNo setup.\n${example}`, ['firestore.rules']).length, 1, example);
  }
});

test('a list item opened under paragraph text does not continue that paragraph', () => {
  const deploy = 'Deploy Firestore rules before the web merge.';
  for (const example of [
    `No setup.\n-      x\nt\n  ~~~\n${deploy}`,
    `No setup.\n- Item\n  1.     x\nlazy\n  \`\`\`md\n${deploy}`,
  ]) {
    assert.equal(prBodyProblems(`${completeBody}\n## Production\n${example}`, ['firestore.rules']).length, 1, example);
  }
  assert.equal(prBodyProblems(`## Change\ntext\n1.     x\nmore\n   ~~~\n${completeBody}`).length, 3);
  // Without a lazy line, the fence is in the item, and the deploy line after it is text.
  assert.deepEqual(prBodyProblems(`${completeBody}\n## Production\n-      x\n  ~~~\n${deploy}`, ['firestore.rules']), []);
});

test('a deploy line after a list marker followed by 5 spaces is indented code', () => {
  const deploy = 'Deploy Firestore rules before the web merge.';
  for (const marker of ['1.     ', '-     ']) {
    assert.equal(prBodyProblems(`${completeBody}\n## Production\n${marker}${deploy}`, ['firestore.rules']).length, 1, marker);
  }
});

test('a tab advances to the next multiple of 4 columns', () => {
  const deploy = 'Deploy Firestore rules before the web merge.';
  assert.equal(prBodyProblems(`## Change\n-     x\n  .\n-\t.\n  \`\`\`\n${completeBody}`).length, 3);
  for (const example of [`-     x\n  .\n-\t.\n  \`\`\`\n${deploy}`, `\n \t${deploy}`]) {
    assert.equal(prBodyProblems(`${completeBody}\n## Production\nNo setup.\n${example}`, ['firestore.rules']).length, 1, example);
  }
  assert.deepEqual(prBodyProblems(`${completeBody}\n## Production\n-\t${deploy}`, ['firestore.rules']), []);
});

test('an unclosed HTML comment hides the rest of the body', () => {
  const deploy = 'Deploy Firestore rules before the web merge.';
  assert.equal(prBodyProblems(`${completeBody}\n## Production\n<!--\n${deploy}`, ['firestore.rules']).length, 1);
});
