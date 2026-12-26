import type { StyledProps } from './props.ts';
import type { ComponentProps, RefObject } from 'react';

import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { X } from '@phosphor-icons/react/dist/csr/X';
import { popupFocus } from './popup-focus.ts';
import { cn } from '../../lib/utils.ts';
import { trackModalOverlay } from './toast.ts';

/**
 * The modal dialog — shadcn's Base UI dialog, drawn in this project's
 * vocabulary: an ink scrim, a white sheet with a hairline and the large
 * shadow, near-square corners. Base UI owns what a hand-rolled focus hook used to:
 * the focus trap, Escape, outside-press dismissal, focus restoration and
 * nested dialogs (the stack). `aria-modal="true"` is written here — Base UI
 * makes the page behind inert but does not write the attribute, and
 * FeedContainer's scroll guard and screen readers both read it.
 *
 * The default motion uses the keyframes in styles/variables.css. Desktop
 * dialogs use transitions in styles/desktop.css so Escape can reverse an
 * unfinished entrance. Base UI waits for both through getAnimations().
 * Native scale preserves Tailwind's translate-based centering. With reduced
 * motion the popup and scrim only fade.
 */
function Dialog(props: ComponentProps<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />;
}

/** `asleep`: a kept-mounted dialog waiting closed (pdf-viewer.tsx) is no overlay for the toasts. */
function DialogPortal({ asleep = false, ...props }: Omit<ComponentProps<typeof DialogPrimitive.Portal>, 'ref'> & { asleep?: boolean }) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} ref={asleep ? undefined : trackModalOverlay} />;
}

function DialogClose(props: ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />;
}

/* No `backdrop-blur` on the scrim: its own opacity is what the fade
   animates, and a blur under an animated opacity is re-resolved every frame
   — the mobile-GPU cost this repo's other backdrops were cleared of.
   `forceRender`, because Base UI leaves the scrim out of a dialog opened
   from inside another one: the paper's options over the full-screen paper
   then showed no dimming and no outside to click to close them. The scrim
   shares the popups' layer, so a nested one lands over the dialog that
   opened it, in the order they were opened. */
function DialogOverlay({ className, ...props }: StyledProps<typeof DialogPrimitive.Backdrop>) {
  return (
    <DialogPrimitive.Backdrop
      data-slot="dialog-overlay"
      forceRender
      className={cn(
        'fixed inset-0 z-[12051] bg-[var(--scrim)]',
        'data-open:[animation:fadeIn_150ms_ease]',
        'data-closed:[animation:fadeOut_150ms_ease_both]',
        className,
      )}
      {...props}
    />
  );
}

/**
 * `overlayClassName` lets a dialog time its own scrim (the palette leaves
 * more slowly than the 150ms above). `initialFocus` / `finalFocus` reach
 * the popup: a dialog that should open on its first field rather than on
 * its close button says so here. `closeLabel` is the accessible name of the
 * X, in the active language — it is bilingual copy like everything else.
 */
function DialogContent({ className, children, showClose = true, showCloseButton, closeLabel = 'Close', overlayClassName, keepMounted, asleep, initialFocus, desktopInitialFocus, ...props }: StyledProps<typeof DialogPrimitive.Popup> & { showClose?: boolean; showCloseButton?: boolean; closeLabel?: string; overlayClassName?: string; keepMounted?: boolean; asleep?: boolean; desktopInitialFocus?: RefObject<HTMLElement | null> }) {
  const withClose = showCloseButton ?? showClose;
  return (
    <DialogPortal keepMounted={keepMounted} asleep={asleep}>
      <DialogOverlay className={overlayClassName} />
      <DialogPrimitive.Popup
        aria-modal="true"
        initialFocus={popupFocus(initialFocus, desktopInitialFocus)}
        data-slot="dialog-content"
        className={cn(
          'fixed left-1/2 top-1/2 z-[12051] w-full max-w-lg -translate-x-1/2 -translate-y-1/2',
          'border border-border bg-card shadow-[var(--shadow-xl)] rounded-xl outline-none',
          'motion-safe:data-open:[animation:dialogIn_180ms_var(--ease-out-expo)]',
          'motion-safe:data-closed:[animation:dialogOut_140ms_var(--ease-out)_both]',
          'motion-reduce:data-open:[animation:fadeIn_150ms_var(--ease-out)]',
          'motion-reduce:data-closed:[animation:fadeOut_140ms_var(--ease-out)_both]',
          className,
        )}
        {...props}
      >
        {children}
        {withClose && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            className="absolute right-3 top-3 grid h-8 w-8 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            aria-label={closeLabel}
          >
            <X size={16} aria-hidden="true" />
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Popup>
    </DialogPortal>
  );
}

/* Prose is serif (design.md, rule 1): a dialog's headline reads like one. */
function DialogTitle({ className, ...props }: StyledProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn('font-serif text-[1.35rem] font-semibold leading-tight tracking-[-0.01em] text-foreground', className)}
      {...props}
    />
  );
}

function DialogDescription({ className, ...props }: StyledProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn('text-[0.8125rem] leading-relaxed text-muted-foreground', className)}
      {...props}
    />
  );
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
};
