import type { StyledProps } from './props.ts';
import type { ComponentProps, RefObject } from 'react';

import { AlertDialog as AlertDialogPrimitive } from '@base-ui/react/alert-dialog';
import { cn } from '../../lib/utils.ts';
import { Button } from './button.tsx';
import { popupFocus } from './popup-focus.ts';
import { trackModalOverlay } from './toast.ts';

/**
 * A dialog that interrupts: `role="alertdialog"`, no outside-press dismissal,
 * the answer has to be one of its buttons. For confirmations with a cost —
 * deleting an account, discarding a draft. Same sheet and motion as Dialog.
 */
function AlertDialog(props: ComponentProps<typeof AlertDialogPrimitive.Root>) {
  return <AlertDialogPrimitive.Root data-slot="alert-dialog" {...props} />;
}

function AlertDialogPortal(props: Omit<ComponentProps<typeof AlertDialogPrimitive.Portal>, 'ref'>) {
  return <AlertDialogPrimitive.Portal data-slot="alert-dialog-portal" {...props} ref={trackModalOverlay} />;
}

function AlertDialogOverlay({ className, ...props }: StyledProps<typeof AlertDialogPrimitive.Backdrop>) {
  return (
    <AlertDialogPrimitive.Backdrop
      data-slot="alert-dialog-overlay"
      className={cn(
        'fixed inset-0 z-[12050] bg-[var(--scrim)]',
        'data-open:[animation:fadeIn_150ms_ease]',
        'data-closed:[animation:fadeOut_150ms_ease_both]',
        className,
      )}
      {...props}
    />
  );
}

function AlertDialogContent({ className, overlayClassName, initialFocus, desktopInitialFocus, ...props }: StyledProps<typeof AlertDialogPrimitive.Popup> & { overlayClassName?: string; desktopInitialFocus?: RefObject<HTMLElement | null> }) {
  return (
    <AlertDialogPortal>
      <AlertDialogOverlay className={overlayClassName} />
      <AlertDialogPrimitive.Popup
        aria-modal="true"
        initialFocus={popupFocus(initialFocus, desktopInitialFocus)}
        data-slot="alert-dialog-content"
        className={cn(
          'fixed left-1/2 top-1/2 z-[12051] w-full max-w-md -translate-x-1/2 -translate-y-1/2',
          'border border-border bg-card shadow-[var(--shadow-xl)] rounded-xl outline-none',
          'motion-safe:data-open:[animation:dialogIn_180ms_var(--ease-out-expo)]',
          'motion-safe:data-closed:[animation:dialogOut_140ms_var(--ease-out)_both]',
          'motion-reduce:data-open:[animation:fadeIn_150ms_var(--ease-out)]',
          'motion-reduce:data-closed:[animation:fadeOut_140ms_var(--ease-out)_both]',
          className,
        )}
        {...props}
      />
    </AlertDialogPortal>
  );
}

function AlertDialogTitle({ className, ...props }: StyledProps<typeof AlertDialogPrimitive.Title>) {
  return (
    <AlertDialogPrimitive.Title
      data-slot="alert-dialog-title"
      className={cn('font-serif text-[1.35rem] font-semibold leading-tight tracking-[-0.01em] text-foreground', className)}
      {...props}
    />
  );
}

function AlertDialogDescription({ className, ...props }: StyledProps<typeof AlertDialogPrimitive.Description>) {
  return (
    <AlertDialogPrimitive.Description
      data-slot="alert-dialog-description"
      className={cn('text-[0.8125rem] leading-relaxed text-muted-foreground', className)}
      {...props}
    />
  );
}

/* `variant` passes through to the shared Button. */
function AlertDialogCancel({ variant = 'outline', ...props }: ComponentProps<typeof AlertDialogPrimitive.Close> & Pick<ComponentProps<typeof Button>, 'variant' | 'size'>) {
  return (
    <AlertDialogPrimitive.Close
      data-slot="alert-dialog-cancel"
      render={<Button variant={variant} />}
      {...props}
    />
  );
}

export {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogOverlay,
  AlertDialogPortal,
  AlertDialogTitle,
};
