import type { PaperAuthor } from '../../models/paper.ts';
import type { HTMLAttributes } from 'react';

export default function AuthorDots({ authors, max = 3, menuFor }: {
  authors: Array<PaperAuthor | string>;
  max?: number;
  menuFor?: (author: PaperAuthor | string) => HTMLAttributes<HTMLSpanElement> | undefined;
}) {
  return (
    <>
      {authors.slice(0, max).map((author, i) => (
        <span key={i} className="pc-author-avatar" style={{ '--i': i }} aria-hidden="true"
          data-initial={(typeof author === 'string' ? author : author.name).charAt(0).toUpperCase()} {...menuFor?.(author)} />
      ))}
      {authors.length > max && (
        <span className="pc-author-avatar" style={{ '--i': max }} aria-hidden="true">
          {`+${authors.length - max}`}
        </span>
      )}
    </>
  );
}
