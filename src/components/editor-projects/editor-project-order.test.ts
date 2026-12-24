import test from 'node:test';
import assert from 'node:assert/strict';
import type { Paper } from '../../models/paper.ts';
import { visibleEditorProjects } from './editor-project-order.ts';

// Synthetic entries in the shape the library hands the UI.
const entry = (id: string, title: string, updatedAt: string) => ({ paperKey: `arxiv:${id}`, paper: ({ id, title, authors: [] as string[] } satisfies Partial<Paper>) as Paper, updatedAt });
const middle = entry('2611.00002', 'Middle', '2026-11-15T09:00:00.000Z');
const newest = entry('2611.00003', 'Newest', '2026-12-01T09:00:00.000Z');
const oldest = entry('2611.00001', 'Oldest', '2026-10-01T09:00:00.000Z');

test('the Editor page lists the most recently edited paper first, or the oldest first when asked', () => {
  const titles = (order: 'recent' | 'oldest') => visibleEditorProjects([middle, newest, oldest], '', order).map(({ paper }) => paper.title);
  assert.deepEqual(titles('recent'), ['Newest', 'Middle', 'Oldest']);
  assert.deepEqual(titles('oldest'), ['Oldest', 'Middle', 'Newest']);
});

test('a search needs every word it holds, in the title or an author name', () => {
  const papers = [
    { ...newest, paper: { ...newest.paper, title: 'Sparse attention for long documents', authors: [{ name: 'Iz Beltagy' }] } as Paper },
    { ...middle, paper: { ...middle.paper, title: 'Dense attention', authors: ['Ashish Vaswani'] } as Paper },
  ];
  assert.deepEqual(visibleEditorProjects(papers, 'ATTENTION beltagy', 'recent').map(({ paper }) => paper.title), ['Sparse attention for long documents']);
  assert.deepEqual(visibleEditorProjects(papers, 'attention', 'recent').length, 2);
});
