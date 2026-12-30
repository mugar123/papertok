import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { startAppModules } from '../../../tests/dom/app-modules.ts';
import { loadWelcomeShell } from '../../../tests/dom/component-modules.ts';
import { renderErrors, translatePage } from '../../../tests/dom/browser-translation.ts';

// The welcome's main button changes its words between screens and while it
// saves. On a page the browser has translated, the new words must replace the
// translated old ones, not leave them on the button.
test('on a translated welcome, the main button shows its new label when it changes', async () => {
  const { WelcomeShell, ThemeProvider, close } = await loadWelcomeShell();
  try {
    const shell = (label: string) => createElement(ThemeProvider, null, createElement(WelcomeShell, {
      stepKey: 'topics',
      direction: 1,
      still: true,
      dots: { count: 3, index: 1, ariaLabel: 'Progress', label: (index, count) => `Step ${index + 1} of ${count}` },
      primary: { label, onClick() {} },
    }, createElement('h1', { className: 'gw-title' }, 'Pick your areas')));
    const { container, rerender } = render(shell('Continue'));
    const button = screen.getByRole('button', { name: 'Continue' });
    assert.ok(translatePage(container) > 0, 'the translator replaced the page text');

    assert.deepEqual(await renderErrors(() => rerender(shell('Saving…'))), []);
    assert.equal(button.textContent, 'Saving…', 'the button says what it does now');
  } finally {
    cleanup();
    await close();
  }
});

// An area with many topics folds them behind "Show N more", which becomes
// "Show less" once pressed. On a translated page it must say so.
test('on a translated welcome, the topic fold\'s button shows its new label when it opens', async () => {
  const { SubtopicsPicker, close } = await loadWelcomeShell();
  try {
    const picker = (expanded: boolean) => createElement(SubtopicsPicker, {
      selectedAreas: new Set(['physics']),
      selectedTopics: new Set<string>(),
      onToggleTopic() {},
      expandedAreas: new Set(expanded ? ['physics'] : []),
      onToggleExpanded() {},
    });
    const { container, rerender } = render(picker(false));
    const fold = container.querySelector('.gw-more');
    assert.match(fold?.textContent ?? '', /^Show \d+ more$/, 'the fold starts closed');
    assert.ok(translatePage(container) > 0, 'the translator replaced the page text');

    assert.deepEqual(await renderErrors(() => rerender(picker(true))), []);
    assert.equal(fold?.textContent, 'Show less', 'the button says what it does now');
  } finally {
    cleanup();
    await close();
  }
});

test('the welcome stylesheet disables selection on chrome while keeping fields, editable elements and alerts selectable', async t => {
  const modules = await startAppModules();
  t.after(() => modules.close());
  const sheet = await modules.load<{ default: string }>('/src/components/public/guest-welcome.css?inline');
  const style = document.createElement('style');
  style.textContent = sheet.default;
  document.head.append(style);
  t.after(() => {
    cleanup();
    style.remove();
  });

  const { container } = render(createElement(
    'main', { className: 'gw' },
    createElement('h1', { className: 'gw-title' }, 'Do you read through a university library?'),
    createElement('input', { type: 'email', placeholder: 'name@university.edu' }),
    createElement('textarea', { placeholder: 'Notes' }),
    createElement('div', { contentEditable: true, suppressContentEditableWarning: true }),
    createElement('div', { contentEditable: '', suppressContentEditableWarning: true }),
    createElement('div', { contentEditable: 'plaintext-only', suppressContentEditableWarning: true }),
    createElement('div', { contentEditable: false }),
    createElement('p', { role: 'alert' }, 'Enter a full university email.'),
  ));

  const root = container.querySelector('.gw')!;
  const input = container.querySelector('input')!;
  const textarea = container.querySelector('textarea')!;
  const editable = container.querySelector('[contenteditable="true"]')!;
  const bareEditable = container.querySelector('[contenteditable=""]')!;
  const plaintext = container.querySelector('[contenteditable="plaintext-only"]')!;
  const nonEditable = container.querySelector('[contenteditable="false"]')!;
  const alert = container.querySelector('[role="alert"]')!;

  assert.equal(window.getComputedStyle(root).getPropertyValue('user-select'), 'none');
  assert.equal(window.getComputedStyle(input).getPropertyValue('user-select'), 'text');
  assert.equal(window.getComputedStyle(textarea).getPropertyValue('user-select'), 'text');
  assert.equal(window.getComputedStyle(editable).getPropertyValue('user-select'), 'text');
  assert.equal(window.getComputedStyle(bareEditable).getPropertyValue('user-select'), 'text');
  assert.equal(window.getComputedStyle(plaintext).getPropertyValue('user-select'), 'text');
  assert.notEqual(window.getComputedStyle(nonEditable).getPropertyValue('user-select'), 'text');
  assert.equal(window.getComputedStyle(alert).getPropertyValue('user-select'), 'text');
  assert.equal(window.getComputedStyle(input, '::placeholder').getPropertyValue('user-select'), 'none');
  assert.equal(window.getComputedStyle(textarea, '::placeholder').getPropertyValue('user-select'), 'none');
});
