import type { UserHighlightChanges } from '../../src/services/user-highlight-service.ts';
export { readerAnnotationChanges } from '../../src/services/user-highlight-service.ts';

export const annotationUndo: { restore: (receipt: UserHighlightChanges) => Promise<'restored' | 'changed' | 'failed'> } = {
  restore: () => Promise.resolve('restored'),
};
export const restoreUserHighlightChanges = (receipt: UserHighlightChanges) => annotationUndo.restore(receipt);
