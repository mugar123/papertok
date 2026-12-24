import type { FormEvent } from 'react';
type InstitutionLinkProps = {
  idPrefix?: string; formId?: string; showSubmit?: boolean;
  onBusyChange?: (busy: boolean) => void; linkedNote?: string;
} & ({ email: string; onEmailChange: (email: string) => void } | { email?: undefined; onEmailChange?: undefined });
import { useEffect, useRef, useState } from 'react';
import { ArrowRight } from '@phosphor-icons/react';
import { actionStart, sameAccount, toastError, toastForAccount } from '../ui/toast.ts';
import { useAuth } from '../../context/auth-context.tsx';
import { getUiErrorMessage } from '../../utils/error-messages.ts';
import { Button } from '../ui/button.tsx';
import { Input } from '../ui/input.tsx';
import { Label } from '../ui/label.tsx';
import InstitutionPill from './institution-pill.tsx';
import InstitutionServices from './institution-services.tsx';
import { cancelInstitutionVerification, pendingInstitutionVerification, sendInstitutionVerification, needsUniversityProof } from '../../services/institution-service.ts';
import { isDesktop } from '../../services/desktop.ts';
import './institution.css';

const COPY = {
  email: 'University email',
  placeholder: 'name@university.edu',
  inbox: 'Check your university inbox. Open the link in this browser while signed into this PaperTok account, then continue in the tab it opens.',
  submit: 'Verify university email',
  submitting: 'Verifying…',
  linked: (name: string) => `Verified with ${name}.`,
  unlink: 'Unlink',
  unlinking: 'Unlinking…',
  linkedNow: 'Institution linked.',
  unlinked: 'Institution unlinked.',
};

/** Shared by Settings and onboarding, whose primary can submit this form. */
export default function InstitutionLink({
  idPrefix = 'institution',
  formId,
  showSubmit = true,
  email: controlledEmail,
  onEmailChange,
  onBusyChange,
  linkedNote,
}: InstitutionLinkProps) {
  const { institution, openInstitutionSettings, linkInstitution, unlinkInstitution } = useAuth();
  const [ownEmail, setOwnEmail] = useState('');
  const controlled = controlledEmail !== undefined;
  const email = controlled ? controlledEmail : ownEmail;
  const setEmail = controlled ? onEmailChange : setOwnEmail;
  const [busy, setOwnBusy] = useState(false);
  const setBusy = (next: boolean) => { setOwnBusy(next); onBusyChange?.(next); };
  const [pending, setPending] = useState(() => pendingInstitutionVerification());
  const [feedback, setFeedback] = useState<{ tone: 'instruction' | 'error'; text: string } | null>(null);
  // A request already pending when the form opens is part of it: Cancel and
  // its message arrive with the other pieces. Only a request or a message that
  // appears afterwards opens its own height, so the window does not grow again
  // once it has arrived.
  const [openedPending] = useState(pending);
  const pendingFromOpening = pending !== null && pending === openedPending;
  // The pill is pinned only when the link lands while this form is on screen,
  // not each time the window opens on an account that was already linked.
  const [wasLinked, setWasLinked] = useState(Boolean(institution));
  const [justLinked, setJustLinked] = useState(false);
  if (wasLinked !== Boolean(institution)) {
    setWasLinked(Boolean(institution));
    setJustLinked(Boolean(institution));
  }
  // Linking swaps the form for the linked row and unlinking swaps it back, so
  // the control that had focus is gone either way. Focus lands on the control
  // that continues the task: Unlink after a link, the field after an unlink.
  const pendingFocus = useRef<'input' | 'unlink' | 'browser' | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const unlinkRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    const replacingBrowserControl = pendingFocus.current === 'browser' && document.activeElement === document.body;
    if (institution && (pendingFocus.current === 'unlink' || replacingBrowserControl)) unlinkRef.current?.focus();
    if (pendingFocus.current === 'input' && !institution) inputRef.current?.focus();
    pendingFocus.current = null;
  }, [institution]);
  const inputId = `${idPrefix}-email`;
  const feedbackId = `${idPrefix}-feedback`;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || pending) return;
    if (isDesktop() && needsUniversityProof(email)) {
      if (event.currentTarget.contains(document.activeElement)) pendingFocus.current = 'browser';
      openInstitutionSettings();
      setFeedback({ tone: 'instruction', text: 'In your browser, sign in to the same PaperTok account and choose Verify university email.' });
      return;
    }
    const startedAt = actionStart();
    setBusy(true);
    setFeedback(null);
    pendingFocus.current = 'unlink';
    try {
      if (needsUniversityProof(email)) {
        await sendInstitutionVerification(email);
        if (!sameAccount(startedAt)) return;
        setPending(pendingInstitutionVerification());
        setEmail('');
        toastForAccount(startedAt, 'Verification email sent', { type: 'success' });
        pendingFocus.current = null;
      } else {
        const linked = await linkInstitution(email);
        if (!sameAccount(startedAt)) return;
        if (!linked) throw new Error('Missing institution');
        setEmail('');
        toastForAccount(startedAt, COPY.linkedNow, { type: 'success' });
      }
    } catch (error) {
      if (!sameAccount(startedAt)) return;
      pendingFocus.current = null;
      const request = pendingInstitutionVerification();
      setPending(request);
      const code = (error as { code?: string } | null)?.code;
      const text = getUiErrorMessage(error, 'INSTITUTION_LINK_FAILED');
      if (request) {
        // Delivery may be uncertain. The pending request still locks the field.
        setFeedback({ tone: 'instruction', text });
      } else if (code === 'INSTITUTION_EMAIL_INVALID' || code === 'INSTITUTION_EMAIL_MISMATCH'
        || code === 'INSTITUTION_EMAIL_NOT_VERIFIED' || code === 'INSTITUTION_NOT_FOUND') {
        setFeedback({ tone: 'error', text });
      } else {
        toastError(text, { startedAt });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleUnlink = async () => {
    if (busy) return;
    const startedAt = actionStart();
    setBusy(true);
    setFeedback(null);
    try {
      pendingFocus.current = 'input';
      await unlinkInstitution();
      toastForAccount(startedAt, COPY.unlinked, { type: 'success' });
    } catch (error) {
      pendingFocus.current = null;
      console.error('Error unlinking institution:', error);
      toastError('Could not unlink your institution. Try again.', { startedAt });
    } finally {
      setBusy(false);
    }
  };

  const feedbackText = feedback?.text || (pending ? COPY.inbox : '');
  // The region stays mounted so each message is announced; the keyed span
  // opens again whenever the message changes.
  const feedbackNode = (
    <p
      id={feedbackId}
      className={`institution-link-feedback${feedback?.tone === 'error' ? ' is-error' : ''}`}
      role={feedback?.tone === 'error' ? 'alert' : 'status'}
      aria-live="polite"
    >
      {feedbackText && <span key={feedbackText} className={pendingFromOpening && !feedback ? undefined : 'institution-link-reveal'}><span>{feedbackText}</span></span>}
    </p>
  );

  if (institution) {
    return (
      <div className={`institution-link is-linked${justLinked ? ' is-just-linked' : ''}`}>
        <InstitutionPill institution={institution} />
        <p className="institution-link-copy">{COPY.linked(institution.name)}{linkedNote ? ` ${linkedNote}` : ''}</p>
        <Button ref={unlinkRef} type="button" variant="outline" size="sm" onClick={() => { void handleUnlink(); }} disabled={busy}>
          {busy ? COPY.unlinking : COPY.unlink}
        </Button>
        <InstitutionServices institution={institution} />
      </div>
    );
  }

  return (
    <form id={formId} className="institution-link" onSubmit={(event) => { void handleSubmit(event); }} noValidate aria-busy={busy || undefined}>
      <Label htmlFor={inputId}>{COPY.email}</Label>
      <div className="institution-link-field">
        <Input
          ref={inputRef}
          id={inputId}
          className="institution-link-input"
          type="email"
          inputMode="email"
          enterKeyHint="go"
          autoComplete="email"
          spellCheck="false"
          placeholder={COPY.placeholder}
          value={pending?.email ?? email}
          onChange={(event) => {
            setEmail(event.target.value);
            if (feedback?.tone === 'error') setFeedback(null);
          }}
          readOnly={busy || Boolean(pending)}
          required
          aria-required="true"
          aria-invalid={feedback?.tone === 'error' ? 'true' : undefined}
          aria-describedby={feedback?.tone === 'error' ? feedbackId : undefined}
        />
        {showSubmit && (
          <Button
            type="submit"
            size="icon-sm"
            className="institution-link-submit"
            aria-label={busy ? COPY.submitting : COPY.submit}
            title={COPY.submit}
            disabled={Boolean(pending)}
            focusableWhenDisabled
            aria-disabled={busy || Boolean(pending) || undefined}
          >
            {busy ? <span className="institution-link-spinner" aria-hidden="true" /> : <ArrowRight size={16} weight="bold" aria-hidden="true" />}
          </Button>
        )}
      </div>
      {pending && (
        <div className={pendingFromOpening ? undefined : 'institution-link-reveal'}>
          <div>
            <Button type="button" variant="outline" className="w-full" onClick={() => {
              cancelInstitutionVerification();
              setPending(null);
              setFeedback(null);
              inputRef.current?.focus();
            }}>Cancel verification</Button>
          </div>
        </div>
      )}
      {feedbackNode}
    </form>
  );
}
