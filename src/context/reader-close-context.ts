import { createContext, useImperativeHandle, useRef, type RefObject } from 'react';

export const ReaderActiveContext = createContext(true);
export const ReaderCloseContext = createContext<RefObject<(() => void) | null> | null>(null);

/** Links share the reader's close without rendering again whenever its callback changes. */
export function useReaderClose(onClose: () => void) {
  const close = useRef<(() => void) | null>(null);
  useImperativeHandle(close, () => onClose, [onClose]);
  return close;
}
