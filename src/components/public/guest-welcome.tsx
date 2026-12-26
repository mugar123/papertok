import type { ComponentProps, MouseEvent, ReactNode } from 'react';
import type { ReadingLevel } from '../../utils/user-settings.ts';

import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight } from '@phosphor-icons/react/dist/csr/ArrowRight';
import { BookmarkSimple } from '@phosphor-icons/react/dist/csr/BookmarkSimple';
import { CaretDown } from '@phosphor-icons/react/dist/csr/CaretDown';
import { CaretUp } from '@phosphor-icons/react/dist/csr/CaretUp';
import { Heart } from '@phosphor-icons/react/dist/csr/Heart';
import { Question } from '@phosphor-icons/react/dist/csr/Question';
import { SignIn } from '@phosphor-icons/react/dist/csr/SignIn';
import { Sparkle } from '@phosphor-icons/react/dist/csr/Sparkle';
import { UserPlus } from '@phosphor-icons/react/dist/csr/UserPlus';
import { isDesktop } from '../../services/desktop.ts';
import { CATEGORIES } from '../../data/categories.ts';
import { Button } from '../ui/button.tsx';
import { GithubMark } from '../ui/github-mark.tsx';
import { getUiErrorMessage } from '../../utils/error-messages.ts';
import GoogleMark from './google-mark.tsx';
import { useProviderSignIn } from './use-provider-sign-in.ts';
import { CollisionNote, PreparingNote, ProviderSpinner } from './provider-sign-in.tsx';
import Petri from '../onboarding/petri.tsx';
import PetriStamp from '../onboarding/petri-stamp.tsx';
import { clearGuestInterests, normalizeGuestAreas, normalizeGuestTopics, saveGuestInterests } from '../../utils/guest-interests.ts';
import { institutionDomainOf } from '../../utils/institution-domain.ts';
import { DigestPreview, LibraryPreview, WelcomeReadingChoice, WelcomeInboxChoice, WelcomeUniversityChoice } from './guest-welcome-preferences.tsx';
import { AreaPicker, SubtopicsPicker, WelcomeCopy, WelcomeShell } from './welcome-shell.tsx';
import useWelcomeStep from './use-welcome-step.ts';
import PrivacyPopover from './privacy-popover.tsx';
import Stars from './stars.tsx';
import './guest-welcome.css';

// The final step saves these answers before sign-up so OnboardingFlow can
// adopt them. Returning readers can sign in from any step.
// Each illustration plays once and stops within five seconds (WCAG 2.2.2).
// Keyboard navigation and Reduce Motion show the final drawings immediately.

const STEPS = ['welcome', 'how', 'topics', 'subtopics', 'reading', 'inbox', 'university'] as const;
const STEP_PETRI: Partial<Record<string, ComponentProps<typeof Petri>['pose']>> = { how: 'welcome', topics: 'flask', reading: 'reading' };
// Where the intro's skip lands: the question, not past it.
const TOPICS_INDEX = STEPS.indexOf('topics');

const COPY = {
  en: {
    progress: 'Progress',
    stepOf: (n: number, total: number) => `Step ${n} of ${total}`,
    back: 'Back',
    skip: 'Skip the intro',
    welcome: {
      kicker: 'Welcome to PaperTok',
      title: <>Scientific papers, <em>in one feed.</em></>,
      lede: 'Like TikTok, but you come out smarter. New papers from your fields, in a feed that learns what you like.',
      cta: 'Get started',
      or: 'or',
      signIn: 'I already have an account',
      github: 'Continue with GitHub',
      google: 'Continue with Google',
    },
    how: {
      kicker: 'Hello',
      title: 'You read science the way you scroll.',
      beats: [
        { title: 'One paper per screen', body: 'Title, authors and abstract. Swipe for the next one.' },
        { title: 'Read its AI summary', body: 'With a free account, many have an AI summary.' },
        { title: 'Your feed learns', body: 'What you like and save decides what you see.' },
      ],
      cta: 'Choose my topics',
    },
    topics: {
      kicker: 'Your topics',
      title: 'What are you into?',
      lede: 'This builds your feed. You can change it later.',
      areasLabel: 'Areas of interest',
      cta: 'Continue',
    },
    subtopics: {
      kicker: 'Fine-tune your feed',
      title: 'Anything more specific?',
      lede: 'The more specific, the more personal your feed.',
      cta: 'Continue',
    },
    reading: {
      kicker: 'Your reading, your way',
      title: 'How deep do you want to go?',
      lede: 'Choose the level your AI summaries start at. Start simple, or keep the scientific depth.',
      cta: 'Continue',
    },
    inbox: {
      kicker: 'Your inbox',
      title: 'A little science in your inbox?',
      lede: 'Once a week, the papers worth your time from the fields you follow, in one short email.',
      cta: 'Continue',
    },
    university: {
      kicker: 'Your university',
      title: 'Do you read through a university library?',
      lede: 'Papers behind a paywall often open through your library.',
      cta: 'Create your account',
      invalid: 'Enter a full university email, like name@university.edu.',
    },
  },
};

// Each illustration rests on its last frame. All three explanations are
// readable as soon as the heading takes focus.
function SwipeDemo() {
  return (
    <div className="gw-demo gw-demo--swipe" aria-hidden="true">
      <div className="gw-demo-phone">
        <div className="gw-demo-track">
          {['physics', 'med', 'cs'].map(field => (
            <div key={field} className="gw-demo-paper" style={{ '--area-accent': CATEGORIES[field].gradient }}>
              <span className="gw-demo-kicker" />
              <span className="gw-demo-title" />
              <span className="gw-demo-title gw-demo-title--short" />
              <span className="gw-demo-line" />
              <span className="gw-demo-line" />
              <span className="gw-demo-line" />
              <span className="gw-demo-line" />
              <span className="gw-demo-line gw-demo-line--short" />
            </div>
          ))}
        </div>
      </div>
      <span className="gw-demo-swipe"><CaretUp size={16} weight="bold" /></span>
    </div>
  );
}

function SummaryDemo() {
  return (
    <div className="gw-demo gw-demo--plain" aria-hidden="true">
      <div className="gw-demo-sheet">
        <div className="gw-demo-dense">
          {Array.from({ length: 7 }, (_, index) => (
            <span key={index} className="gw-demo-line gw-demo-line--dense" />
          ))}
        </div>
        <div className="gw-demo-plain">
          <span className="gw-demo-spark"><Sparkle size={15} /></span>
          {[0.92, 0.78, 0.6].map(width => (
            <span key={width} className="gw-demo-highlight" style={{ '--w': width }} />
          ))}
        </div>
      </div>
    </div>
  );
}

function LearnDemo() {
  return (
    <div className="gw-demo gw-demo--learn" aria-hidden="true">
      <div className="gw-demo-keys">
        <span className="gw-demo-key gw-demo-key--like"><Heart size={15} /></span>
        <span className="gw-demo-key gw-demo-key--save"><BookmarkSimple size={15} /></span>
        <span className="gw-demo-key gw-demo-key--follow"><UserPlus size={15} /></span>
      </div>
      <div className="gw-demo-list">
        {['bio', 'econ', 'math'].map(field => (
          <div key={field} className="gw-demo-row" style={{ '--area-accent': CATEGORIES[field].gradient }}>
            <span className="gw-demo-row-title" />
            <span className="gw-demo-row-line" />
          </div>
        ))}
      </div>
    </div>
  );
}

const BEAT_DEMOS = [SwipeDemo, SummaryDemo, LearnDemo];

export default function GuestWelcome({ onSignIn }: { onSignIn?: () => void }) {
  const copy = COPY.en;
  const { stepIndex, direction, still, goTo } = useWelcomeStep(STEPS.length);
  const [readingLevel, setReadingLevel] = useState<ReadingLevel>('university');
  // Opt-in: off until the visitor turns it on.
  const [emailDigest, setEmailDigest] = useState(false);
  const [institutionEmail, setInstitutionEmail] = useState('');
  const [universityError, setUniversityError] = useState('');
  const universityEmail = useRef<HTMLInputElement>(null);
  const hero = useRef<HTMLDivElement | null>(null);

  // The landing's account button opens the two providers under it, in place.
  const [accountOpen, setAccountOpen] = useState(false);
  const { pendingProvider, collision, error: signInError, readiness, retry, signIn } = useProviderSignIn('onboarding');
  const preparing = readiness === 'preparing';
  const waiting = readiness !== 'ready';
  const preparingId = useId();
  const [selected, setSelected] = useState(() => new Set<string>());
  const [selectedTopics, setSelectedTopics] = useState(() => new Set<string>());
  const [expandedAreas, setExpandedAreas] = useState(() => new Set<string>());
  const toggleExpanded = (key: string) => setExpandedAreas((previous) => {
    const next = new Set(previous);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  const step = STEPS[stepIndex];
  const onLanding = step === 'welcome';
  const stepCopy: { kicker: string; title: ReactNode; lede?: string; cta: string } = copy[step];
  const isTopics = step === 'topics';
  const isSubtopics = step === 'subtopics';
  const isQuestion = isTopics || isSubtopics;

  // A short Mac window can end just after the account button. Keep its
  // expanded options together and leave keyboard focus on the disclosure.
  useLayoutEffect(() => {
    if (!isDesktop() || !onLanding || !accountOpen) return;
    hero.current?.querySelector('.gw-providers')?.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
  }, [accountOpen, onLanding]);

  // A visitor can dismiss sign-up, edit an answer and use Sign in instead.
  // Only Create your account submits the revised answers for a redirect.
  const toggleArea = (key: string) => {
    clearGuestInterests();
    const removing = selected.has(key);
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    // An area let go takes its topics with it, so ticking it again starts
    // from the whole area rather than from a narrowing nobody can see.
    if (removing) {
      const ofArea = new Set(Object.keys(CATEGORIES[key].subcategories));
      setSelectedTopics(previous => new Set([...previous].filter(id => !ofArea.has(id))));
    }
  };

  const toggleTopic = (id: string) => {
    clearGuestInterests();
    setSelectedTopics((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const primary = (event: MouseEvent<HTMLButtonElement>) => {
    if (step !== 'university') {
      goTo(stepIndex + 1, event);
      return;
    }
    if (selected.size === 0) return;
    if (institutionEmail.trim() && !institutionDomainOf(institutionEmail)) {
      setUniversityError(copy.university.invalid);
      universityEmail.current?.focus();
      return;
    }
    // Save again on each attempt so edits survive a provider redirect.
    const areas = normalizeGuestAreas(Array.from(selected));
    saveGuestInterests({ areas, topics: normalizeGuestTopics(Array.from(selectedTopics), areas), readingLevel, emailDigest, institutionEmail });
    onSignIn?.();
  };

  // The areas have to be answered. The topics do not: every area left
  // un-narrowed stands for all of it, so the last button is always live.
  const primaryDisabled = isQuestion && selected.size === 0;

  const petriPose = STEP_PETRI[step];

  const copyBlock = (
    <>
      {step === 'inbox' && <DigestPreview stamp={<PetriStamp />} />}
      {step === 'university' && <LibraryPreview stamp={<PetriStamp />} />}
      <WelcomeCopy
        kicker={petriPose
          ? <Petri pose={petriPose} level={readingLevel} label={stepCopy.kicker} className="gw-petri" />
          : step === 'inbox' || step === 'university' ? null : stepCopy.kicker}
        title={stepCopy.title}
        lede={stepCopy.lede}
      />
    </>
  );

  return (
    <WelcomeShell
      stepKey={step}
      direction={direction}
      still={still}
      className={onLanding ? 'gw--landing' : undefined}
      landing={onLanding}
      stageClassName={stepIndex >= TOPICS_INDEX ? 'gw-stage--topics' : undefined}
      dots={{ count: STEPS.length, index: stepIndex, label: copy.stepOf, ariaLabel: copy.progress }}
      primary={{ label: stepCopy.cta, onClick: primary, disabled: primaryDisabled }}
      back={stepIndex > 0 ? { onClick: event => goTo(stepIndex - 1, event), label: copy.back } : null}
      // The intro's skip lands on the question, wherever there is intro left.
      skip={stepIndex < TOPICS_INDEX ? { onClick: event => goTo(TOPICS_INDEX, event), label: copy.skip } : null}
      backdrop={onLanding && (
        <>
          <span className="gw-plate gw-plate--scrolls" aria-hidden="true" />
          <span className="gw-plate gw-plate--microscope" aria-hidden="true" />
          <span className="gw-plate gw-plate--lab" aria-hidden="true" />
          {!still && <Stars avoid={hero} />}
        </>
      )}
      barAction={(
        <>
          {/* Here and not in WelcomeShell: account onboarding shares the shell
              and has Settings. A visitor can object before answering anything,
              so Privacy is on the landing too. The landing carries its own
              account button, so the bar's Sign in starts on the next screen.
              On the landing it wears the theme switch's halftone beside it. */}
          <PrivacyPopover className={`gw-bar-button${onLanding ? ' btn-halftone' : ''}`} />
          {/* Help is a public page: a visitor can read what each button does,
              and what needs an account, before signing in. A new tab, because
              the answers chosen so far live only in this page's state. */}
          <Link to="/help" target="_blank" rel="noopener noreferrer" className={`gw-bar-button${onLanding ? ' btn-halftone' : ''}`} aria-label="Help (opens in a new tab)" title="Help (opens in a new tab)">
            <Question size={17} aria-hidden="true" />
          </Link>
          {!onLanding && (
            <button type="button" className="gw-sign-in" onClick={onSignIn}>
              <SignIn size={15} aria-hidden="true" />
              Sign in
            </button>
          )}
        </>
      )}
    >
      {step === 'welcome' ? (
        <>
          <div ref={hero}>
            {copyBlock}
            <div className="gw-cta">
              <Button variant="engraved" size="lg" className="w-full" onClick={primary}>
                {copy.welcome.cta}
                <ArrowRight size={16} aria-hidden="true" />
              </Button>
              <p className="gw-or">{copy.welcome.or}</p>
              <Button
                variant="halftone"
                size="lg"
                className="w-full"
                aria-expanded={accountOpen}
                aria-controls="gw-providers"
                onClick={() => setAccountOpen(open => !open)}
              >
                {copy.welcome.signIn}
                <CaretDown size={14} weight="bold" aria-hidden="true" className="gw-account-caret" />
              </Button>
              {/* Keep the closed providers out of the tab order. */}
              <div id="gw-providers" className="gw-providers" data-open={accountOpen ? '' : undefined} inert={!accountOpen}>
                <div>
                  <Button
                    variant="outline"
                    size="lg"
                    className="w-full"
                    onClick={() => { void signIn('github'); }}
                    disabled={waiting}
                    focusableWhenDisabled
                    aria-describedby={waiting ? preparingId : undefined}
                  >
                    {preparing || pendingProvider === 'github' ? <ProviderSpinner /> : <GithubMark size={18} />}
                    {/* The label in its own span, as in the sign-in modal: the mark
                        before it swaps with a spinner, and React cannot insert
                        before a text node a browser's translator has replaced. */}
                    <span>{copy.welcome.github}</span>
                  </Button>
                  <Button
                    variant="outline"
                    size="lg"
                    className="w-full"
                    onClick={() => { void signIn('google'); }}
                    disabled={waiting}
                    focusableWhenDisabled
                    aria-describedby={waiting ? preparingId : undefined}
                  >
                    {preparing || pendingProvider === 'google' ? <ProviderSpinner /> : <GoogleMark size={18} />}
                    <span>{copy.welcome.google}</span>
                  </Button>
                  <PreparingNote id={preparingId} state={readiness} onRetry={retry} keepLine={false} />
                  {/* Always mounted and displayed, even empty, so the alert is a
                      live region before its text arrives. */}
                  <p className="gw-providers-note" role="alert">
                    {collision
                      ? <CollisionNote email={collision.email} />
                      : signInError ? getUiErrorMessage(signInError, 'AUTH_FAILED') : ''}
                  </p>
                </div>
              </div>
            </div>
          </div>
        </>
      ) : copyBlock}

      {step === 'how' && (
        <ol className="gw-beats">
          {copy.how.beats.map((beat, index) => {
            const Demo = BEAT_DEMOS[index];
            return (
              <li key={beat.title} className="gw-beat">
                <div className="gw-beat-demo"><Demo /></div>
                <div className="gw-beat-copy">
                  <h2 className="gw-beat-title">{beat.title}</h2>
                  <p className="gw-beat-body">{beat.body}</p>
                </div>
              </li>
            );
          })}
        </ol>
      )}

      {step === 'reading' && <WelcomeReadingChoice level={readingLevel} onChange={level => { clearGuestInterests(); setReadingLevel(level); }} />}
      {step === 'inbox' && <WelcomeInboxChoice subscribed={emailDigest} onChange={subscribed => { clearGuestInterests(); setEmailDigest(subscribed); }} />}
      {step === 'university' && (
        <WelcomeUniversityChoice
          ref={universityEmail}
          email={institutionEmail}
          error={universityError}
          onChange={email => { clearGuestInterests(); setInstitutionEmail(email); setUniversityError(''); }}
        />
      )}

      {isTopics && <AreaPicker selected={selected} onToggle={toggleArea} label={copy.topics.areasLabel} />}

      {isSubtopics && (
        <SubtopicsPicker
          selectedAreas={selected}
          selectedTopics={selectedTopics}
          onToggleTopic={toggleTopic}
          expandedAreas={expandedAreas}
          onToggleExpanded={toggleExpanded}
        />
      )}
    </WelcomeShell>
  );
}
