import { toast, type ExternalToast } from 'sonner';

/** The portal of each modal overlay on screen, those leaving included (`trackModalOverlay`). */
const overlayPortals = new Map<HTMLElement, number>();
let nextOverlay = 0;
/** Who is signed in as far as toasts know: a user ID, null for nobody, undefined until auth first answers. */
let signedIn: string | null | undefined;
/** Counts the account changes (`forgetAccountToasts`). */
let account = 0;
/** The ids of the toasts shown for the account signed in (`toastForAccount`). */
let accountToasts = new Set<string | number>();
/** Notifications waiting for the overlays opened after their action started to leave. */
let held: Array<{ overlayAtStart: number; show: () => void }> = [];
let heldCount = 0;

/** When an action whose error can come late started (`actionStart`). */
export type ActionStart = { overlay: number; account: number };

/**
 * Whether an overlay has started to leave: Base UI marks its popup, the
 * portal's first `*-content` slot, closed as the leave starts, and detaches
 * the portal once the leave has played.
 */
function isLeaving(portal: HTMLElement) {
  return portal.querySelector('[data-slot$="-content"]')?.hasAttribute('data-closed') ?? false;
}

/**
 * A newer overlay can replace the original at the same depth. Track opening
 * order so a late answer waits for that replacement too. Skip any dialog
 * already closed and those dismissed by the press itself.
 */
function latestOverlay(leaving = 0) {
  return [...overlayPortals].filter(([portal]) => !isLeaving(portal)).at(-1 - leaving)?.[1] ?? 0;
}

/** `within`: an element of the overlay the action belongs to, when others can have opened over it already. */
export function actionStart({ leaving = 0, within = null }: { leaving?: number; within?: Node | null } = {}): ActionStart {
  const own = within && [...overlayPortals].find(([portal]) => portal.contains(within));
  return { overlay: own ? own[1] : latestOverlay(leaving), account };
}

/** Whether the account that started an action is still the one signed in. */
export function sameAccount(startedAt: ActionStart) {
  return startedAt.account === account;
}

/** Show a result once no dialog opened after the action still covers it. */
export function afterOverlaysSince(startedAt: ActionStart, show: () => void) {
  if (!sameAccount(startedAt)) return;
  if (latestOverlay() <= startedAt.overlay) show();
  else held.push({ overlayAtStart: startedAt.overlay, show });
}

/**
 * An error toast that stays until it is closed. `startedAt` is
 * `actionStart()` when the action that failed started. An error of an action
 * started before the account changed is never shown: the reader now is
 * someone else, or signed out. When an overlay has opened over that action
 * since, such as the search palette over a page whose Follow settles late, the
 * error waits for it to leave: on a phone it would sit over the overlay,
 * outside its focus trap, where Escape closes the overlay and leaves the
 * toast. Left out, the error belongs to what is on top now, such as an action
 * inside the open dialog, and appears at once, since it is the reader's only
 * answer to that action. An overlay already playing its leave holds nothing
 * back. It is announced when it appears. The id is returned
 * either way.
 */
export function toastError(title: Parameters<typeof toast.error>[0], { startedAt = actionStart(), ...options }: ExternalToast & { startedAt?: ActionStart } = {}) {
  const errorOptions = { duration: Infinity, closeButton: true, ...options };
  if (sameAccount(startedAt) && latestOverlay() <= startedAt.overlay) return toast.error(title, errorOptions);
  heldCount += 1;
  const id = options.id ?? `held-error-${heldCount}`;
  afterOverlaysSince(startedAt, () => { toast.error(title, { ...errorOptions, id }); });
  return id;
}

/**
 * A toast about what account `uid` holds, such as the sources of its custom
 * feed still loading, which can name its own searches. It is put away when
 * the account changes (`forgetAccountToasts`), and it is never shown once
 * `uid` is no longer the account signed in: a page's effect can still run for
 * the previous account after auth has named the next one.
 */
export function toastForAccount(owner: string | ActionStart, title: Parameters<typeof toast>[0], { type, ...options }: ExternalToast & { type?: 'success' | 'loading' } = {}) {
  if (typeof owner === 'string' ? owner !== signedIn : !sameAccount(owner)) return;
  const active = new Set(toast.getToasts().map(shown => shown.id));
  for (const id of accountToasts) if (!active.has(id)) accountToasts.delete(id);
  const id = type ? toast[type](title, options) : toast(title, options);
  accountToasts.add(id);
  return id;
}

/**
 * Called with whoever auth says is signed in, `uid` or null, each time it
 * says so. When the account changed, by signing out or in, here or in another
 * tab, the errors of what the account before did are not this reader's, and
 * an Undo or other action on a toast would act for the reader now: puts away
 * the error toasts, those with an action and those shown for that account,
 * forgets the pending notices waiting for an overlay, and keeps
 * `toastError` from showing those of actions still under way. A toast put
 * away here leaves Sonner's list at once, so a Toaster that mounts later is
 * not given it again. The same account again, as when the profile load is
 * tried again, keeps them.
 */
export function forgetAccountToasts(uid: string | null) {
  if (uid === signedIn) return;
  signedIn = uid;
  account += 1;
  held = [];
  const forAccount = accountToasts;
  accountToasts = new Set();
  for (const shown of toast.getToasts()) {
    if (forAccount.has(shown.id) || ('duration' in shown && shown.duration === Infinity) || ('action' in shown && shown.action)) toast.dismiss(shown.id);
  }
}

/**
 * Escape puts away the toasts that stay until they are closed. Such a toast
 * (an error) on a phone sits at the top, over the page's back, Follow and
 * Share. Its close button comes before the page in the tab order, so a reader
 * whose focused control it covered had to move focus away to reach it and see
 * that control (WCAG 2.4.11). Sonner's own Escape only collapses an expanded
 * stack and never dismisses a toast. Toasts that leave on their own (an Undo, a
 * loading message) are kept. An Escape something else already took (a
 * dialog, menu or sheet, which Base UI cancels; the search field clearing its
 * query) is left alone, so it does that and keeps the toast. A control on the
 * page keeps focus, also when the toasts put away were the last and Sonner
 * still remembers a control from an earlier visit to them
 * (`returnFocusFromToasts`).
 */
function dismissToastsOnEscape(doc: Document, event: Pick<KeyboardEvent, 'key' | 'defaultPrevented' | 'isComposing'>) {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
  const focused = doc.activeElement;
  if (focused !== doc.body && !doc.querySelector('[data-sonner-toaster]')?.contains(focused)) returnFocusFromToasts(doc);
  dismissPersistentToasts(true);
}

/** Mounted once, by the Toaster; returns the way to stop listening. */
export function listenForToastEscape(target: Pick<Window, 'addEventListener' | 'removeEventListener' | 'document'>) {
  // The app mounts Sonner before its dialogs. Let Sonner collapse the stack
  // and restart its timers, then stop Escape before Base UI closes a dialog.
  const leaveStack = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
    const focused = target.document.activeElement;
    if (!(focused instanceof HTMLElement) || !focused.closest('[data-sonner-toaster]')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    focused.blur();
    dismissPersistentToasts(true);
  };
  const onKeyDown = (event: KeyboardEvent) => { dismissToastsOnEscape(target.document, event); };
  // Sonner pauses dismissal on Alt+T, but only resumes it on Escape or
  // pointer leave. Tab can also leave the stack without moving the pointer.
  const resumeOnBlur = (event: FocusEvent) => {
    const stack = event.target instanceof HTMLElement && event.target.closest('[data-sonner-toaster]');
    if (!stack || stack.matches(':hover') || (event.relatedTarget instanceof Node && stack.contains(event.relatedTarget))) return;
    stack.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: target.document.body }));
  };
  target.document.addEventListener('focusout', resumeOnBlur);
  target.document.addEventListener('keydown', leaveStack);
  target.addEventListener('keydown', onKeyDown);
  return () => {
    target.document.removeEventListener('focusout', resumeOnBlur);
    target.document.removeEventListener('keydown', leaveStack);
    target.removeEventListener('keydown', onKeyDown);
  };
}

/** Puts away the toasts that stay until they are closed, and keeps those that leave on their own. */
function dismissPersistentToasts(escape = false) {
  for (const shown of toast.getToasts()) {
    if (!('duration' in shown) || shown.duration !== Infinity) continue;
    if (shown.className === 'pt-reminder') {
      // Only a deliberate dismissal answers an account reminder. Its owner hides it behind dialogs.
      if (!escape) continue;
      shown.onDismiss?.(shown);
    }
    toast.dismiss(shown.id);
  }
}

/**
 * Sonner (2.0.8) remembers the control that had focus when focus entered the
 * toasts (Alt+T, Tab, a press on an action) and focuses it again when focus
 * leaves them, or when the last toast has left. A focused button that leaves
 * with its toast never tells Sonner, so that memory can outlive the visit.
 * Save to list, opened from the "Add to list" action, lost focus to the
 * card's Save behind it (WCAG 2.4.3): Sonner took focus back as the sheet
 * took it from the action, or once the toasts the sheet put away had left.
 * So, as an overlay opens and before it takes focus, Sonner hears that focus
 * has left the toasts. Focus in them, or lost with a toast, goes back to that
 * control now; the overlay takes it from there and returns it there on close.
 * Focus on any other control stays where it is. The desktop app draws the
 * reminders in a second list of the same Toaster, which shares that memory:
 * the list that holds focus is the one focus leaves, not the first one.
 */
function returnFocusFromToasts(doc: Document) {
  const focused = doc.activeElement;
  const toasts = focused?.closest('[data-sonner-toaster]') ?? doc.querySelector('[data-sonner-toaster]');
  if (!toasts) return;
  toasts.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  if (focused instanceof HTMLElement && focused !== doc.body && !toasts.contains(focused)) focused.focus({ preventScroll: true });
}

/**
 * The ref of every modal overlay's portal: the dialog, alert dialog, drawer
 * and sheet in this folder, and so the search palette, the reader, save to
 * list, related papers and every confirmation built on them. The portal
 * attaches as the overlay opens, before that frame is painted and before the
 * overlay takes focus, and detaches
 * once its leave has played. On a phone, or at 400% zoom, these overlays cover
 * the screen and trap focus, and an error toast over one sits outside the
 * trap, where Escape closes the overlay and leaves the toast. So opening one
 * puts away the errors raised before it, and `afterOverlaysSince` holds an
 * notice whose caller noted `actionStart()` before it opened
 * (the Follow presses) until it leaves. Popovers, tooltips, selects
 * and dropdown menus are anchored to their control and never cover the
 * screen, so they do neither; a menu drawn as a dialog or drawer, such as the
 * paper's More menu or a menu on a phone, counts as an overlay.
 */
export function trackModalOverlay(portal: HTMLElement | null) {
  if (!portal) return undefined;
  returnFocusFromToasts(portal.ownerDocument);
  overlayPortals.set(portal, ++nextOverlay);
  dismissPersistentToasts();
  return () => {
    overlayPortals.delete(portal);
    const open = latestOverlay();
    const due = held.filter(waiting => waiting.overlayAtStart >= open);
    held = held.filter(waiting => waiting.overlayAtStart < open);
    for (const waiting of due) waiting.show();
  };
}

let copyNoticeId: ReturnType<typeof toast.success> | undefined;

export function confirmCopy(title = 'Text copied') {
  const front = toast.getToasts().at(-1);
  if (copyNoticeId !== undefined && (front?.id !== copyNoticeId || !('title' in front) || front.title !== title)) {
    // Keep earlier copy notices in the stack so hover expands previous
    // notifications; only renew in place when the same copy is already front.
    copyNoticeId = undefined;
  }
  const id = toast.success(title, {
    id: copyNoticeId,
    onAutoClose: release,
    onDismiss: release,
  });
  copyNoticeId = id;
  return id;

  // An exiting Sonner toast still owns its ID until its leave finishes.
  function release() {
    if (copyNoticeId === id) copyNoticeId = undefined;
  }
}
