/*
 * Adapted from Lattice (https://github.com/lattice-writer/lattice), commit
 * f57fe500a7c956e05e879938c593f5ebc11245a5, src/overleaf/ot.ts (preciseOps)
 * and src/editor/codemirror-host.tsx (opsChange).
 * Copyright 2026 Leonardo and the Lattice contributors.
 * Licensed under Apache-2.0; see public/licenses/lattice/LICENSE.
 * Changed for PaperTok: only snapshot diffing, returning a CodeMirror ChangeSet; predicates reordered and redundant assertions removed.
 */
import { ChangeSet } from '@codemirror/state';
import { changedRuns, splitLines, type ChangedRun } from './changed-runs.ts';

type OtOp = { p: number; d?: string; i?: string };

/** Separate edits leave selections in the unchanged text between them in place. */
export function sourceChanges(before: string, after: string): ChangeSet {
  return preciseOps(before, after).reduce(
    (changes, op) => changes.compose(ChangeSet.of({ from: op.p, to: op.p + (op.d?.length ?? 0), insert: op.i ?? '' }, changes.newLength)),
    ChangeSet.empty(before.length),
  );
}

/** Narrow changed lines to characters so untouched text within a line also keeps its position. */
function preciseOps(before: string, after: string): OtOp[] {
  return changeOps(before, after, 0, true, true);
}

/** At most this many lines added or removed are matched up line by line; see `changedRuns`. */
const MAX_CHANGED_LINES = 400;
/** At most this many characters added or removed in one run are matched up one by one. */
const MAX_CHANGED_CHARS = 400;

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

function changeOps(before: string, after: string, at: number, byLine: boolean, byChar: boolean): OtOp[] {
  if (before === after) return [];
  let prefix = 0;
  const maxPrefix = Math.min(before.length, after.length);
  while (prefix < maxPrefix && before[prefix] === after[prefix]) prefix += 1;
  // Two emoji can share half a UTF-16 pair. Keep both halves in the same change.
  if (prefix > 0 && isHighSurrogate(before.charCodeAt(prefix - 1))) prefix -= 1;
  let suffix = 0;
  const maxSuffix = maxPrefix - prefix;
  while (suffix < maxSuffix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix += 1;
  if (suffix > 0 && isLowSurrogate(before.charCodeAt(before.length - suffix))) suffix -= 1;
  const removed = before.slice(prefix, before.length - suffix);
  const inserted = after.slice(prefix, after.length - suffix);
  const [removedLines, insertedLines] = [splitLines(removed), splitLines(inserted)];
  // A pure insertion or deletion is one run however many lines it spans.
  const lineRuns = byLine && removed && inserted && (removedLines.length > 1 || insertedLines.length > 1)
    ? changedRuns(removedLines, insertedLines, MAX_CHANGED_LINES)
    : null;
  if (lineRuns && lineRuns.length > 1) return runOps(removedLines, insertedLines, lineRuns, at + prefix, byChar);
  if (byChar && removed && inserted) {
    // Split by code point, so no run cuts a character in half.
    const [removedChars, insertedChars] = [Array.from(removed), Array.from(inserted)];
    const charRuns = changedRuns(removedChars, insertedChars, MAX_CHANGED_CHARS);
    if (charRuns && charRuns.length > 1) return runOps(removedChars, insertedChars, charRuns, at + prefix, false);
  }
  // These positions refer to sequential edits, so removal precedes insertion.
  return [
    ...(removed ? [{ p: at + prefix, d: removed }] : []),
    ...(inserted ? [{ p: at + prefix, i: inserted }] : []),
  ];
}

/**
 * Ops for `runs` of `removed` pieces that became `inserted` ones, the
 * removed pieces starting at `at`. Each run is trimmed on its own, and lands
 * where the runs before it left the text: ops apply one after another.
 */
function runOps(removed: string[], inserted: string[], runs: ChangedRun[], at: number, byChar: boolean): OtOp[] {
  const starts = [0];
  for (const piece of removed) starts.push(starts.at(-1)! + piece.length);
  const ops: OtOp[] = [];
  let shift = 0;
  for (const run of runs) {
    const was = removed.slice(run.aFrom, run.aTo).join('');
    const is = inserted.slice(run.bFrom, run.bTo).join('');
    ops.push(...changeOps(was, is, at + starts[run.aFrom] + shift, false, byChar));
    shift += is.length - was.length;
  }
  return ops;
}

