import type { ComponentProps } from 'react';

import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { CheckCircle } from '@phosphor-icons/react/dist/csr/CheckCircle';
import { CircleNotch } from '@phosphor-icons/react/dist/csr/CircleNotch';
import { Info } from '@phosphor-icons/react/dist/csr/Info';
import { Warning } from '@phosphor-icons/react/dist/csr/Warning';
import { WarningCircle } from '@phosphor-icons/react/dist/csr/WarningCircle';
import { XCircle } from '@phosphor-icons/react/dist/csr/XCircle';
import { isDesktop } from '../../services/desktop.ts';
import { useEffect } from 'react';
import sonnerStyles from 'sonner/dist/styles.css?url';
import './sonner.css';
import { Toaster as Sonner } from 'sonner';
import { useTheme } from '../../context/theme-context.tsx';
import { listenForToastEscape } from './toast.ts';

// Sonner rebinds its document listener whenever the hotkey array changes.
// Keep it ahead of our Escape handler as notifications arrive and leave.
const notificationHotkey = ['altKey', 'KeyT'];
const modifiers = ['altKey', 'ctrlKey', 'metaKey', 'shiftKey'] as const;

/** Sonner's own test of its hotkey: each key is a held modifier or the key's code. */
function pressedHotkey(event: KeyboardEvent) {
  return notificationHotkey.every(key => modifiers.some(modifier => modifier === key && event[modifier]) || event.code === key);
}

/**
 * Sonner (2.0.8) gives Alt+T the list it drew last, the reminders' at the
 * bottom right, and forgets it when that list leaves while the notices' stays.
 * The render that Alt+T's expansion causes then also returns focus to the
 * control Sonner remembers. Heard after Sonner's own listener: when Sonner
 * focused no list, focus the first one holding a live notification once that
 * render is done, unless focus has gone somewhere else meanwhile.
 */
function focusToastsOnHotkey(event: KeyboardEvent) {
  if (!pressedHotkey(event)) return;
  const lists = () => Array.from(document.querySelectorAll<HTMLElement>('[data-sonner-toaster]'));
  const focused = document.activeElement;
  if (lists().some(list => list.contains(focused))) return;
  setTimeout(() => {
    if (document.activeElement !== focused) return;
    lists().find(list => list.querySelector('[data-sonner-toast]:not([data-removed="true"])'))?.focus();
  }, 0);
}

function observeToasts(region: HTMLElement | null) {
  if (!region) return;
  // Absolute cards contribute no layout height. Measure Sonner's expanded items
  // so only stacks taller than the available space scroll and clip shadows.
  // Sonner draws one list per position: the notices and the reminders. The
  // reminders grow up from the window's foot, so their collapsed card counts too.
  const lists = () => Array.from(region.querySelectorAll<HTMLElement>('[data-sonner-toaster]'));
  const sizeStack = () => {
    for (const list of lists()) {
      const shown = list.dataset.yPosition === 'bottom' ? ':is([data-expanded="true"], [data-front="true"])' : '[data-expanded="true"]';
      const measured = Array.from(list.querySelectorAll<HTMLElement>(`${shown}:not([data-removed="true"])`));
      const height = measured.reduce(
        (max, item) => Math.max(max, (parseFloat(item.style.getPropertyValue('--offset')) || 0) + item.offsetHeight),
        0,
      );
      const value = height ? `${height}px` : '';
      if (list.style.getPropertyValue('--stack-height') !== value) list.style.setProperty('--stack-height', value);
      list.toggleAttribute('data-scrollable', height > list.clientHeight + 1);
    }
  };
  const resize = new ResizeObserver(sizeStack);
  const sync = () => {
    for (const list of lists()) resize.observe(list);
    sizeStack();
  };
  const observer = new MutationObserver(() => {
    sync();
    // Release focus before paint so Sonner can restore the previous control
    // when an action becomes inert during dismissal or collapse.
    const active = region.ownerDocument.activeElement;
    if (!(active instanceof HTMLElement) || !region.contains(active)) return;
    const item = active.closest<HTMLElement>('[data-sonner-toast]');
    if (!item) return;
    const { removed, front, expanded } = item.dataset;
    if (removed === 'true' || (front === 'false' && expanded === 'false')) active.blur();
  });
  observer.observe(region, { subtree: true, childList: true, attributeFilter: ['data-removed', 'data-front', 'data-expanded', 'style'] });
  sync();
  return () => { observer.disconnect(); resize.disconnect(); };
}

/**
 * One live region for the app, at one fixed top-right anchor in every layout.
 * In the desktop app the account reminders, which stay until answered, ask for
 * the bottom right (`position`), where no bar or header has controls they
 * would cover: Sonner draws them in a second list of the same region.
 */
function Toaster(props: ComponentProps<typeof Sonner>) {
  const { theme } = useTheme();
  const desktopApp = isDesktop();
  const topOffset = desktopApp
    ? 'calc(max(var(--title-height), var(--inset-top)) + var(--space-2))'
    : 'calc(var(--nav-total) + var(--space-2))';
  useEffect(() => listenForToastEscape(window), []);
  useEffect(() => {
    if (!desktopApp) return undefined;
    window.addEventListener('keydown', focusToastsOnHotkey);
    return () => window.removeEventListener('keydown', focusToastsOnHotkey);
  }, [desktopApp]);
  return (
    <>
      {/* The packaged CSP requires a same-origin stylesheet for Sonner's layout. */}
      {desktopApp && <link rel="stylesheet" href={sonnerStyles} precedence="default" />}
      <Sonner
        ref={desktopApp ? observeToasts : undefined}
        hotkey={notificationHotkey}
        theme={theme}
        position="top-right"
        offset={{ top: topOffset, right: 'var(--space-4)', ...(desktopApp && { bottom: 'var(--space-4)' }) }}
        mobileOffset={{ top: topOffset, left: 8, right: 8, ...(desktopApp && { bottom: 'var(--space-4)' }) }}
        gap={desktopApp ? 8 : 10}
        className="toaster group"
        icons={{
          success: desktopApp
            ? <Check size={16} weight="bold" aria-hidden="true" />
            : <CheckCircle size={16} weight="fill" aria-hidden="true" />,
          info: <Info size={16} aria-hidden="true" />,
          warning: <Warning size={16} aria-hidden="true" />,
          error: desktopApp
            ? <WarningCircle size={16} weight="bold" aria-hidden="true" />
            : <XCircle size={16} weight="fill" aria-hidden="true" />,
          loading: <CircleNotch size={16} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />,
        }}
        style={{
          '--width': desktopApp ? 'min(20rem, calc(100vw - 1rem))' : 'min(24rem, calc(100vw - 2rem))',
          '--normal-bg': 'var(--bg-card)',
          '--normal-text': 'var(--text-primary)',
          '--normal-border': 'var(--border-default)',
          '--border-radius': 'var(--radius-lg)',
        }}
        toastOptions={{ style: { fontFamily: 'var(--font-body)' } }}
        {...props}
      />
    </>
  );
}

export { Toaster };
