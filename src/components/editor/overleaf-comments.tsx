import { useEffect, useId, useState } from 'react';
import type { EditorOverleafThread, EditorScope } from '../../models/latex-editor.ts';
import { latexEditor } from '../../services/latex-editor.ts';
import { Button } from '../ui/button.tsx';
import { Textarea } from '../ui/textarea.tsx';
import { actionStart, toastError, toastForAccount } from '../ui/toast.ts';

const TIME = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' });

function failure(cause: unknown) {
  return cause instanceof Error && cause.message ? cause.message : 'Overleaf did not answer.';
}

/**
 * The linked Overleaf project's comment threads, newest activity first, with a reply under each open
 * one. Overleaf's listing does not say which passage a thread is on, so threads are shown without
 * their place, and resolving waits until it does.
 */
export function OverleafComments({ scope, readOnly }: { scope: EditorScope; readOnly: boolean }) {
  const { uid, paperKey } = scope;
  const [threads, setThreads] = useState<EditorOverleafThread[] | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState('');
  const [replying, setReplying] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const base = useId();

  useEffect(() => {
    let current = true;
    latexEditor.overleafComments({ uid, paperKey }).then(
      list => { if (current) { setThreads(list); setError(''); } },
      (cause: unknown) => { if (current) setError(failure(cause)); },
    );
    return () => { current = false; };
  }, [uid, paperKey, attempt]);

  const reply = async (thread: EditorOverleafThread) => {
    const submitted = drafts[thread.id] ?? '';
    const content = submitted.trim();
    if (!content) return;
    const startedAt = actionStart();
    setReplying(thread.id);
    try {
      await latexEditor.overleafReply({ uid, paperKey }, thread.id, content);
      // Only the reply that was sent leaves the field: words typed while it went stay.
      setDrafts(current => (current[thread.id] === submitted ? { ...current, [thread.id]: '' } : current));
      toastForAccount(startedAt, 'Reply sent to Overleaf', { type: 'success' });
      setAttempt(count => count + 1);
    } catch (cause) {
      toastError(`The reply was not sent. ${failure(cause)}`, { startedAt });
    } finally {
      setReplying(null);
    }
  };

  const latest = (thread: EditorOverleafThread) => thread.messages.at(-1)?.timestamp ?? 0;
  const ordered = threads ? [...threads].sort((a, b) => Number(a.resolved) - Number(b.resolved) || latest(b) - latest(a)) : null;

  return (
    <section className="le-overleaf-comments" aria-labelledby={`${base}-heading`}>
      <div className="le-overleaf-row">
        <h3 id={`${base}-heading`} className="le-label">Comments</h3>
        <Button variant="ghost" size="sm" onClick={() => setAttempt(count => count + 1)}>Refresh</Button>
      </div>
      <p className="le-note-line">Shared with everyone on the linked Overleaf project.</p>
      {ordered === null && !error && <p className="le-note-line" role="status">Loading comments from Overleaf…</p>}
      {ordered?.length === 0 && <p className="le-note-line">This project has no comments.</p>}
      {ordered && ordered.length > 0 && (
        <ul className="le-threads">
          {ordered.map(thread => {
            const first = thread.messages[0];
            const field = `${base}-${thread.id}`;
            return (
              <li key={thread.id} className="le-thread" data-resolved={thread.resolved || undefined}>
                {thread.resolved && <p className="le-mono">Resolved{thread.resolvedBy ? ` by ${thread.resolvedBy}` : ''}</p>}
                <ol className="le-thread-messages">
                  {thread.messages.map(message => (
                    <li key={message.id}>
                      <p className="le-mono le-comment-meta">
                        <span>{message.mine ? 'You' : message.authorName}</span>
                        <time dateTime={new Date(message.timestamp).toISOString()}>{TIME.format(message.timestamp)}</time>
                      </p>
                      <p className="le-thread-text">{message.content}</p>
                    </li>
                  ))}
                </ol>
                {!thread.resolved && !readOnly && (
                  <form className="le-note-form" onSubmit={(event) => { event.preventDefault(); void reply(thread); }}>
                    <label htmlFor={field} className="visually-hidden">Reply to {first ? (first.mine ? 'your comment' : `${first.authorName}’s comment`) : 'this thread'}</label>
                    <Textarea id={field} rows={2} placeholder="Reply" value={drafts[thread.id] ?? ''} onChange={event => setDrafts(current => ({ ...current, [thread.id]: event.target.value }))} />
                    <div className="le-note-actions">
                      <Button type="submit" size="sm" disabled={replying !== null || !drafts[thread.id]?.trim()}>
                        {replying === thread.id ? 'Sending…' : 'Reply'}
                      </Button>
                    </div>
                  </form>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {error && (
        <div className="le-overleaf-row">
          <p className="le-error" role="alert">{error}</p>
          {threads === null && <Button variant="outline" size="sm" onClick={() => setAttempt(count => count + 1)}>Try again</Button>}
        </div>
      )}
    </section>
  );
}
