/**
 * Every card shows the latest tap or list choice while it waits for a check or write.
 * The first tap runs at once. Further taps replace the waiting one until it
 * starts or an explicit operation (a list picked, an Undo) follows it.
 *
 * A tap's operation resolves to the saved state it left the paper in, when it
 * knows it. The follow-up is handed that state (`from`): the screen's copy
 * catches up a render later, and a refused save taken back in the meantime
 * would otherwise read as saved.
 *
 * Dropping those taps left the button still for as long as Firestore took to
 * acknowledge the writes, and for good when an acknowledgement never came.
 * The queue still waits for those acknowledgements; the button and the
 * notice (`use-quick-save.ts`) no longer do.
 */
type SaveRun = (target: boolean, from: boolean | undefined) => Promise<boolean | undefined>;
type ExplicitSave = (latest: () => boolean) => Promise<void>;
type SaveIntent = { target: boolean; sealed: boolean; run: SaveRun } | { target: true; sealed: true };

export function saveRequests() {
  const running = new Map<string, { done: Promise<void>; supersede: () => void }>();
  const settled = new Map<string, boolean>();
  const wanted = new Map<string, SaveIntent>();
  const listeners = new Set<() => void>();
  const notify = () => { listeners.forEach(listener => listener()); };

  function chain(key: string, operation: ExplicitSave, intent?: SaveIntent) {
    const previous = running.get(key);
    previous?.supersede();
    if (intent) wanted.set(key, intent);
    let latest = true;
    const run = async () => operation(() => latest);
    const next = previous ? previous.done.then(run, run) : run();
    running.set(key, { done: next, supersede: () => { latest = false; } });
    if (intent) notify();
    return next.finally(() => {
      if (intent && wanted.get(key) === intent) {
        wanted.delete(key);
        notify();
      }
      if (!latest) return;
      running.delete(key);
      settled.delete(key);
    });
  }

  function runTap(key: string, run: SaveRun, target: boolean) {
    const from = settled.get(key);
    settled.delete(key);
    return run(target, from).then((state) => {
      if (state !== undefined) settled.set(key, state);
    });
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    wanted: (key: string) => wanted.get(key)?.target,
    running: (key: string) => running.has(key),
    tap(key: string, target: boolean, run: SaveRun) {
      const queued = wanted.get(key);
      if (queued && !queued.sealed) {
        queued.target = target;
        queued.run = run;
        notify();
        return running.get(key)!.done;
      }
      const next = { target, run, sealed: false };
      return chain(key, () => {
        next.sealed = true;
        return runTap(key, next.run, next.target);
      }, next);
    },
    after(key: string, operation: ExplicitSave, { saveToList = false } = {}) {
      // A press after an Undo must never replace a press that came before it.
      const queued = wanted.get(key);
      if (queued) queued.sealed = true;
      // A list choice fills the bookmark while it verifies the paper. A tap
      // can supersede its visible state but cannot replace the list write.
      return chain(key, latest => {
        settled.delete(key);
        return operation(latest);
      }, saveToList ? { target: true, sealed: true } : undefined);
    },
  };
}

// Cards and the list picker can write the same interaction, including under
// different provider IDs. A new sign-in must never inherit an old pending tap.
export const paperSaves = saveRequests();
export const saveKey = (uid: string | undefined, interactionId: string, session: number) => JSON.stringify([uid, interactionId, session]);

/**
 * A save: the mark fills the button now, after the saved document was issued
 * (`issued`), and the acknowledgements come after. A refused write takes the
 * mark back and rethrows, unless the paper was already saved when the
 * operation began: an Undo can land on a paper the reader has saved again by
 * hand, and a refused Undo must not take that save back.
 */
export async function markThenConfirm({ alreadySaved, issued, mark, unmark, confirm, onSaved }: {
  alreadySaved: boolean;
  issued: Promise<unknown> | null;
  mark: () => Promise<void>;
  unmark: () => Promise<void>;
  confirm: () => Promise<void>;
  onSaved: () => void;
}) {
  try {
    await Promise.all([issued, mark()]);
    await confirm();
  } catch (error) {
    if (!alreadySaved) void unmark();
    throw error;
  }
  if (!alreadySaved) onSaved();
}

export async function unmarkThenConfirm<T>({ unmark, confirm, restore, onRemoved }: {
  unmark: () => Promise<void>;
  confirm: () => Promise<T | null>;
  restore: () => Promise<void>;
  onRemoved: () => void;
}) {
  try {
    await unmark();
    const result = await confirm();
    if (result === null) {
      await restore();
      return null;
    }
    onRemoved();
    return result;
  } catch (error) {
    await restore();
    throw error;
  }
}

export async function writeSaveDestinations({ previousReadLater, nextReadLater, writeReadLater, writeLists }: {
  previousReadLater: boolean;
  nextReadLater: boolean;
  writeReadLater: (value: boolean) => Promise<unknown>;
  writeLists: () => Promise<void>;
}) {
  const changedReadLater = previousReadLater !== nextReadLater;
  if (changedReadLater) await writeReadLater(nextReadLater);
  try {
    await writeLists();
  } catch (error) {
    if (changedReadLater) await writeReadLater(previousReadLater);
    throw error;
  }
}
