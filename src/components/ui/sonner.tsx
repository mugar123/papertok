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

function observeToasts(region: HTMLElement | null) {
  if (!region) return;
  // Absolute cards contribute no layout height. Measure Sonner's expanded items
  // so only stacks taller than the available space scroll and clip shadows.
  const sizeStack = () => {
    const list = region.querySelector<HTMLElement>('[data-sonner-toaster]');
    if (!list) return;
    const expanded = Array.from(list.querySelectorAll<HTMLElement>('[data-expanded="true"]:not([data-removed="true"])'));
    const height = expanded.reduce(
      (max, item) => Math.max(max, (parseFloat(item.style.getPropertyValue('--offset')) || 0) + item.offsetHeight),
      0,
    );
    const value = height ? `${height}px` : '';
    if (list.style.getPropertyValue('--stack-height') !== value) list.style.setProperty('--stack-height', value);
    list.toggleAttribute('data-scrollable', height > list.clientHeight + 1);
  };
  const resize = new ResizeObserver(sizeStack);
  const sync = () => {
    const list = region.querySelector('[data-sonner-toaster]');
    if (list) resize.observe(list);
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

/** The Toaster of the desktop account reminders (email, ORCID): a toast with this `toasterId` goes there. */
export const REMINDER_TOASTER = 'reminders';

/**
 * One live region for the app, at one fixed top-right anchor in every layout.
 * In the desktop app the account reminders, which stay until answered, get a
 * second region at the bottom right, where no bar or header has controls
 * they would cover.
 */
function Toaster(props: ComponentProps<typeof Sonner>) {
  const { theme } = useTheme();
  const desktopApp = isDesktop();
  const topOffset = desktopApp
    ? 'calc(max(var(--title-height), var(--inset-top)) + var(--space-2))'
    : 'calc(var(--nav-total) + var(--space-2))';
  const reminderOffset = { bottom: 'var(--space-4)', right: 'var(--space-4)' };
  useEffect(() => listenForToastEscape(window), []);
  const shared = {
    hotkey: notificationHotkey,
    theme,
    gap: desktopApp ? 8 : 10,
    className: 'toaster group',
    icons: {
      success: desktopApp
        ? <Check size={16} weight="bold" aria-hidden="true" />
        : <CheckCircle size={16} weight="fill" aria-hidden="true" />,
      info: <Info size={16} aria-hidden="true" />,
      warning: <Warning size={16} aria-hidden="true" />,
      error: desktopApp
        ? <WarningCircle size={16} weight="bold" aria-hidden="true" />
        : <XCircle size={16} weight="fill" aria-hidden="true" />,
      loading: <CircleNotch size={16} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />,
    },
    style: {
      '--width': desktopApp ? 'min(20rem, calc(100vw - 1rem))' : 'min(24rem, calc(100vw - 2rem))',
      '--normal-bg': 'var(--bg-card)',
      '--normal-text': 'var(--text-primary)',
      '--normal-border': 'var(--border-default)',
      '--border-radius': 'var(--radius-lg)',
    },
    toastOptions: { style: { fontFamily: 'var(--font-body)' } },
  } satisfies ComponentProps<typeof Sonner>;
  return (
    <>
      {/* The packaged CSP requires a same-origin stylesheet for Sonner's layout. */}
      {desktopApp && <link rel="stylesheet" href={sonnerStyles} precedence="default" />}
      <Sonner
        ref={desktopApp ? observeToasts : undefined}
        {...shared}
        position="top-right"
        offset={{ top: topOffset, right: 'var(--space-4)' }}
        mobileOffset={{ top: topOffset, left: 8, right: 8 }}
        {...props}
      />
      {desktopApp && (
        <Sonner
          id={REMINDER_TOASTER}
          containerAriaLabel="Reminders"
          ref={observeToasts}
          {...shared}
          position="bottom-right"
          offset={reminderOffset}
          mobileOffset={reminderOffset}
        />
      )}
    </>
  );
}

export { Toaster };
