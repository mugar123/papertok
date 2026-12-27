import { useEffect, useId, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Link } from 'react-router-dom';
import { CircleNotch } from '@phosphor-icons/react/dist/csr/CircleNotch';
import { Clock } from '@phosphor-icons/react/dist/csr/Clock';
import { Envelope } from '@phosphor-icons/react/dist/csr/Envelope';
import { PaperPlaneTilt } from '@phosphor-icons/react/dist/csr/PaperPlaneTilt';
import { useAuth } from '../../context/auth-context.tsx';
import { useEmailNotifications } from '../../context/email-notifications-context.tsx';
import { useFollowing } from '../../context/following-context.tsx';
import { useLanguage } from '../../context/language-context.tsx';
import { DIGEST_PAPER_LIMITS } from '../../services/email-notification-service.ts';
import { emailProviderProblemText, emailServiceState } from '../../utils/email-health.ts';
import { emailFollowsNotice } from './email-follows-notice.ts';
import { Button } from '../ui/button.tsx';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog.tsx';
import { Drawer, DrawerDescription, DrawerTitle } from '../ui/drawer.tsx';
import { SettingsSheet } from '../settings/settings-sheet.tsx';
import { isDesktop } from '../../services/desktop.ts';
import { Label } from '../ui/label.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select.tsx';
import { Switch } from '../ui/switch.tsx';
import { Working } from '../ui/working.tsx';
import { toast } from 'sonner';
import { actionStart, afterOverlaysSince, sameAccount, toastError, toastForAccount } from '../ui/toast.ts';
import useIsPhone from '../../hooks/use-is-phone.ts';
import '../settings/settings-sheet.css';
import './email-notification-modal.css';

const ERROR_COPY = {
  en: {
    EMAIL_NOT_CONFIGURED: 'Email updates have not been configured yet.',
    EMAIL_AUTH_REQUIRED: 'Sign in again to configure email updates.',
    EMAIL_ADDRESS_NOT_VERIFIED: 'Confirm your email address with your sign-in provider before enabling email updates.',
    EMAIL_PROVIDER_AUTH_FAILED: 'The email provider rejected the configured credential.',
    EMAIL_SENDER_NOT_VERIFIED: 'The email sender domain has not been verified yet.',
    EMAIL_PROVIDER_LIMIT: 'The sending limit has temporarily been reached.',
    EMAIL_PROVIDER_RATE_LIMIT: 'Resend is limiting requests for now. Try again in a few minutes.',
    EMAIL_TEST_RATE_LIMIT: 'Wait one minute before sending another test.',
    EMAIL_TEST_DAILY_LIMIT: 'The daily limit for test emails has been reached. You can send another after 00:00 UTC.',
    EMAIL_TEST_OPENALEX_BUDGET: "PaperTok has paused test emails to keep the day's OpenAlex budget for opening papers and the feed. You can send one again by 00:00 UTC at the latest.",
    EMAIL_TEST_RECIPIENT_RESTRICTED: 'Resend rejected this recipient. Check that the sender domain is verified.',
    EMAIL_DATA_LOADING: 'We are still loading what you follow. Try again in a few seconds.',
    EMAIL_FOLLOWS_REQUIRED: 'Follow a topic, author, institution or project, choose your subjects, or connect ORCID to enable emails.',
    EMAIL_SEND_FAILED: 'The test email could not be sent.',
    EMAIL_TIMEOUT: 'The email service is taking too long.',
    EMAIL_UNAVAILABLE: 'The email service is not available right now.',
  },
};

const MIN_TEST_SENDING_MS = 900;
const TEST_COOLDOWN_MS = 5000;

const wait = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds));

const MAX_PAPERS_OPTIONS = DIGEST_PAPER_LIMITS.map(value => ({ value, label: String(value) }));

/**
 * SettingsPage keeps this mounted and drives it through `isOpen`, so the
 * Dialog is controlled from outside: every way out (the X, Escape, the
 * scrim) reports `onOpenChange(false)`, which is the parent's `onClose`, and
 * Base UI plays the leave before the popup goes.
 */
export default function EmailNotificationModal({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const { language } = useLanguage();
  const { emailDigestPending } = useAuth();
  const enabledId = useId();
  const countId = useId();
  const {
    preferences,
    health,
    loading,
    saving,
    testing,
    notificationDataReady,
    digestCovered,
    hasCitationSource,
    digestSendReady,
    digestTurnedOff,
    savePreferences,
    sendTest,
  } = useEmailNotifications();
  const { followedEntities } = useFollowing();
  const followsNotice = emailFollowsNotice(followedEntities, emailDigestPending, digestCovered, hasCitationSource);
  const heading = useRef<HTMLHeadingElement | null>(null);
  const [draft, setDraft] = useState(preferences);
  const [testState, setTestState] = useState<'idle' | 'sending' | 'cooldown'>('idle');
  const opening = useRef(0);
  const failure = useRef<{ id?: string | number } | null>(null);
  const clearFailure = () => {
    if (failure.current?.id !== undefined) toast.dismiss(failure.current.id);
    failure.current = null;
  };
  const preferencesRef = useRef(preferences);
  const cooldownTimer = useRef<number | null>(null);
  const isPhone = useIsPhone();

  useEffect(() => {
    preferencesRef.current = preferences;
  }, [preferences]);

  // Escape, the scrim and the focus trap are the Dialog's own; what is left
  // here is the draft, reset from the saved preferences on every opening.
  useEffect(() => {
    if (!isOpen) return undefined;
    const timeoutId = setTimeout(() => {
      setDraft(preferencesRef.current);
      setTestState('idle');
    }, 0);
    return () => {
      opening.current += 1;
      clearFailure();
      clearTimeout(timeoutId);
      if (cooldownTimer.current !== null) window.clearTimeout(cooldownTimer.current);
    };
  }, [isOpen]);

  const errorMessage = (error: unknown) => {
    const code = (error as { code?: string } | null)?.code;
    const messages: Record<string, string> = ERROR_COPY[language];
    return code && Object.hasOwn(messages, code) ? messages[code] : messages.EMAIL_UNAVAILABLE;
  };

  const showFailure = (error: unknown, startedAt: ReturnType<typeof actionStart>) => {
    const attempt: { id?: string | number } = {};
    failure.current = attempt;
    afterOverlaysSince(startedAt, () => {
      if (failure.current === attempt) attempt.id = toastError(errorMessage(error), { startedAt });
    });
  };

  const handleSave = async () => {
    clearFailure();
    const startedAt = actionStart();
    const current = opening.current;
    try {
      const saved = await savePreferences(draft);
      if (current !== opening.current) return;
      toastForAccount(startedAt, saved.enabled ? 'Email updates enabled.' : 'Email updates disabled.', { type: 'success' });
    } catch (error) {
      if (current === opening.current) showFailure(error, startedAt);
    }
  };

  const handleTest = async () => {
    clearFailure();
    const startedAt = actionStart();
    const current = opening.current;
    const sentAt = Date.now();
    setTestState('sending');
    try {
      const result = await sendTest({ ...draft, enabled: true });
      const remainingSendingTime = MIN_TEST_SENDING_MS - (Date.now() - sentAt);
      if (remainingSendingTime > 0) await wait(remainingSendingTime);
      if (current !== opening.current || !sameAccount(startedAt)) return;
      const saved = result.preferences;
      setDraft(saved);
      toastForAccount(startedAt, `Test email sent to ${saved.email}.`, { type: 'success' });
      setTestState('cooldown');
      cooldownTimer.current = window.setTimeout(() => setTestState('idle'), TEST_COOLDOWN_MS);
    } catch (error) {
      if (current !== opening.current) return;
      setTestState('idle');
      showFailure(error, startedAt);
    }
  };

  const emailService = emailServiceState(health);
  const toggleDisabled = loading || (emailService === 'down' && !draft.enabled) || (!digestCovered && !draft.enabled);
  const optionsDisabled = !draft.enabled || loading;
  const statusUnknown = !loading && emailService === 'unknown';
  const providerDown = !loading && emailService === 'down';

  // On a phone the same content is a bottom sheet, like the other sheets
  // Settings opens; the handle and a swipe take the place of the X.
  const Title = isPhone ? DrawerTitle : DialogTitle;
  const Description = isPhone ? DrawerDescription : DialogDescription;
  const content = (
    <>
      <header>
        <div className={`email-notification-icon${providerDown ? ' is-down' : ''}`}><Envelope size={20} aria-hidden="true" /></div>
        <div>
          <Title ref={heading} tabIndex={isDesktop() ? -1 : undefined}>{'Email updates'}</Title>
          <Description>{'Receive a weekly digest even when PaperTok is closed.'}</Description>
        </div>
      </header>

      <div className="email-notification-body" data-base-ui-swipe-ignore="">
        {statusUnknown && (
          <div className="email-notification-provider-warning is-info">
            <strong>{'Email status unknown'}</strong>
            <span>{'PaperTok could not check the email service just now. You can still change these settings. Reload the page in a few minutes to check again.'}</span>
          </div>
        )}
        {providerDown && (
          <div className="email-notification-provider-warning">
            <strong>{'Email updates unavailable'}</strong>
            <span>{emailProviderProblemText(health.code)}</span>
          </div>
        )}
        {digestTurnedOff && (
          <div className="email-notification-provider-warning is-info">
            <strong>{'Email updates turned off'}</strong>
            <span>Follow a topic, author, institution or project, choose your subjects, or connect ORCID. Then switch email updates back on here.</span>
          </div>
        )}
        {!loading && notificationDataReady && followsNotice && (
          <div className="email-notification-provider-warning is-follows">
            <strong><Link to={hasCitationSource ? '/profile' : '/settings/following'} onClick={onClose}>{followsNotice.heading}</Link></strong>
            <span>{followsNotice.body}</span>
          </div>
        )}
        <div className="email-notification-toggle-row">
          <Label htmlFor={enabledId}>
            <strong id={`${enabledId}-label`}>Enable email updates</strong>
            <small id={`${enabledId}-hint`}>They will be sent to {draft.email || preferences.email}</small>
          </Label>
          <Switch
            id={enabledId}
            aria-labelledby={`${enabledId}-label`}
            aria-describedby={`${enabledId}-hint`}
            className="email-notification-switch"
            checked={Boolean(draft.enabled)}
            onCheckedChange={checked => { clearFailure(); setDraft(current => ({ ...current, enabled: checked })); }}
            disabled={toggleDisabled}
          />
        </div>

        <div className={`email-notification-options ${draft.enabled ? '' : 'is-disabled'}`}>
          <div className="email-notification-count">
            <Label htmlFor={countId}>
              <strong id={`${countId}-label`}>Maximum per email</strong>
              <small id={`${countId}-hint`}>PaperTok will send fewer when there are not enough high-quality matches</small>
            </Label>
            <Select
              items={MAX_PAPERS_OPTIONS}
              value={draft.maxPapers || 5}
              onValueChange={value => { clearFailure(); setDraft(current => ({ ...current, maxPapers: Number(value) })); }}
              disabled={optionsDisabled}
            >
              <SelectTrigger id={countId} className="email-notification-count-trigger"
                aria-labelledby={`${countId}-label`} aria-describedby={`${countId}-hint`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {MAX_PAPERS_OPTIONS.map(option => (
                  <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        <div className="email-notification-schedule">
          <Clock size={16} aria-hidden="true" />
          <span>{'Prepared on Mondays when there are updates. Delivery may take longer if sending is limited.'}</span>
        </div>
      </div>

      <footer onKeyDown={event => { if (event.key === 'Enter' && event.repeat) event.preventDefault(); }}>
        <Button
          variant="outline"
          size="sm"
          className={`email-notification-test ${testState === 'sending' ? 'is-sending' : ''}`}
          onClick={() => { void handleTest(); }}
          disabled={saving || testing || loading || !notificationDataReady || !digestCovered || !digestSendReady || emailService === 'down' || testState !== 'idle'}
          focusableWhenDisabled={testing || testState !== 'idle'}
          aria-live="polite"
          aria-busy={testState === 'sending'}
        >
          <AnimatePresence mode="wait" initial={false}>
            {testState === 'sending' ? (
              <motion.span key="sending" initial={{ opacity: 0, y: 3 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -3 }}>
                <CircleNotch className="email-notification-test-spinner" size={16} /> {'Sending…'}
              </motion.span>
            ) : (
              <motion.span key="idle" initial={{ opacity: 0, y: 3 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -3 }}>
                <PaperPlaneTilt size={16} /> {'Send test'}
              </motion.span>
            )}
          </AnimatePresence>
        </Button>
        <Button
          size="sm"
          className="email-notification-save"
          onClick={() => { void handleSave(); }}
          disabled={saving || testing || testState === 'sending' || loading || !notificationDataReady || (draft.enabled && (emailService === 'down' || !digestCovered || !digestSendReady))}
          focusableWhenDisabled={saving}
          aria-busy={saving}
        >
          {saving ? <Working>Saving…</Working> : 'Save changes'}
        </Button>
      </footer>
    </>
  );

  if (isPhone) {
    return (
      <Drawer open={isOpen} onOpenChange={nextOpen => { if (!nextOpen) onClose(); }}>
        <SettingsSheet desktopInitialFocus={heading} className="settings-sheet email-notification-sheet" overlayClassName="settings-sheet-backdrop">
          {content}
        </SettingsSheet>
      </Drawer>
    );
  }

  return (
    <Dialog open={isOpen} onOpenChange={nextOpen => { if (!nextOpen) onClose(); }} modal>
      <DialogContent
        desktopInitialFocus={heading}
        className="email-notification-modal"
        overlayClassName="email-notification-backdrop"
        closeLabel={'Close'}
      >
        {content}
      </DialogContent>
    </Dialog>
  );
}
