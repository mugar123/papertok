import type { ComponentPropsWithRef } from 'react';
import { CaretLeft } from '@phosphor-icons/react/dist/csr/CaretLeft';

/** A single pointer and keyboard target for full-window navigation. */
export function DesktopBack({ children, ...props }: ComponentPropsWithRef<'button'>) {
  return (
    <button type="button" className="dt-back" {...props}>
      <CaretLeft size={14} weight="bold" aria-hidden />
      <span>{children}</span>
    </button>
  );
}
