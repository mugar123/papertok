import type { FocusEvent, ReactNode, Ref } from 'react';
import type { Icon } from '@phosphor-icons/react/lib';
import type { ReadingLevel } from '../../utils/user-settings.ts';
import { BookOpen } from '@phosphor-icons/react/dist/csr/BookOpen';
import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { Flask } from '@phosphor-icons/react/dist/csr/Flask';
import { GraduationCap } from '@phosphor-icons/react/dist/csr/GraduationCap';
import { LockSimple } from '@phosphor-icons/react/dist/csr/LockSimple';
import { LockSimpleOpen } from '@phosphor-icons/react/dist/csr/LockSimpleOpen';
import { isDesktop } from '../../services/desktop.ts';
import { CATEGORIES } from '../../data/categories.ts';
import { Input } from '../ui/input.tsx';
import { Label } from '../ui/label.tsx';
import { Switch } from '../ui/switch.tsx';

const LEVELS: { id: ReadingLevel; title: string; icon: Icon; description: string }[] = [
  { id: 'beginner', title: 'Beginner', icon: BookOpen, description: 'Everyday language. Ideas explained from scratch.' },
  { id: 'university', title: 'University', icon: GraduationCap, description: 'Core concepts, context, and the science behind them.' },
  { id: 'researcher', title: 'Researcher', icon: Flask, description: 'Technical depth, methods, and nuance. Clearly structured.' },
];

// A short Mac window can fit a radio or switch while some of its label
// is still behind the header or footer. Keep them together on Tab or arrows.
function revealFocusedChoice(event: FocusEvent<HTMLLabelElement>) {
  if (isDesktop() && event.target.matches(':focus-visible')) {
    event.currentTarget.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
  }
}

export function WelcomeReadingChoice({ level, onChange }: { level: ReadingLevel; onChange: (level: ReadingLevel) => void }) {
  return <div className="gw-preferences">
    <fieldset className="gw-levels">
      <legend className="visually-hidden">Default AI summary reading level</legend>
      {LEVELS.map(option => <label className="gw-level" key={option.id} onFocus={revealFocusedChoice}>
        <input type="radio" name="welcome-reading-level" value={option.id} checked={level === option.id} onChange={() => onChange(option.id)}/>
        <option.icon size={24} aria-hidden="true"/>
        <strong>{option.title}</strong>
        <span>{option.description}</span>
      </label>)}
    </fieldset>
    <p className="gw-preference-note">With a free account, supported papers with full text have an AI summary. You can change the level for any paper.</p>
  </div>;
}

// The letter that comes out of the envelope is a real paper, cited as it was
// published (the same one drifts past the welcome's first screen). The two
// behind it are unnamed: only their fields' colours show.
const DIGEST_LETTER = {
  field: 'physics',
  title: 'Observation of Gravitational Waves from a Binary Black Hole Merger',
  authors: 'LIGO Scientific and Virgo Collaborations',
  venue: 'Phys. Rev. Lett.',
  year: 2016,
  hook: 'Two black holes merged 1.3 billion light-years away, and for the first time we heard it.',
};
const DIGEST_BEHIND = [
  { key: 'bio', accent: CATEGORIES.bio.gradient, settle: 'translateY(30px) rotate(-6deg)' },
  { key: 'cs', accent: CATEGORIES.cs.gradient, settle: 'translateY(22px) rotate(5deg)' },
];

export function DigestPreview({ stamp }: { stamp?: ReactNode }) {
  const field = CATEGORIES[DIGEST_LETTER.field];
  return <div className="gw-digest-preview" aria-hidden="true">
    <div className="gw-env">
      <div className="gw-env-back"/>
      <div className="gw-env-flap">
        <svg viewBox="0 0 240 150" preserveAspectRatio="none"><path d="M0 0.5 L120 93 L240 0.5"/></svg>
      </div>
      <div className="gw-env-slot">
        {DIGEST_BEHIND.map(letter => <div
          key={letter.key}
          className="gw-env-letter gw-env-letter--behind"
          style={{ '--area-accent': letter.accent, transform: letter.settle }}
        >
          <span className="gw-demo-title"/>
          <span className="gw-demo-title gw-demo-title--short"/>
        </div>)}
        <div className="gw-env-letter" style={{ '--area-accent': field.gradient }}>
          <strong lang="en">{DIGEST_LETTER.title}</strong>
          <span className="gw-env-authors">{DIGEST_LETTER.authors}</span>
          <span className="gw-env-hook">{DIGEST_LETTER.hook}</span>
          <span className="gw-env-venue">{DIGEST_LETTER.venue}</span>
        </div>
      </div>
      <div className="gw-env-pocket">
        <svg viewBox="0 0 240 150" preserveAspectRatio="none"><path d="M0.5 0.5 L120 87 L239.5 0.5 M0.5 149.5 L98 76 M239.5 149.5 L142 76"/></svg>
      </div>
      {stamp}
    </div>
  </div>;
}

// The digest is opt-in: off until the visitor turns it on. A yes travels with
// the other answers and is saved on the account at onboarding; the
// subscription itself starts with the account's first follow, because the
// digest is built from follows (EmailNotificationsContext).
export function WelcomeInboxChoice({ subscribed, onChange }: { subscribed: boolean; onChange: (subscribed: boolean) => void }) {
  return <div className="gw-preferences gw-inbox">
    <label className="gw-digest-optin" data-checked={subscribed ? '' : undefined} onFocus={revealFocusedChoice}>
      <span className="gw-digest-optin-text">
        <strong id="gw-digest-optin-title">Email me the weekly digest</strong>
        <span id="gw-digest-optin-desc">Starts with your first follow. Unsubscribe anytime.</span>
      </span>
      <Switch
        className="data-checked:border-[var(--accent-success)] data-checked:bg-[var(--accent-success)]"
        checked={subscribed}
        onCheckedChange={checked => onChange(Boolean(checked))}
        aria-labelledby="gw-digest-optin-title"
        aria-describedby="gw-digest-optin-desc"
      />
    </label>
  </div>;
}

export function WelcomeUniversityChoice({ ref, email, error, onChange }: {
  ref: Ref<HTMLInputElement>;
  email: string;
  error: string;
  onChange: (email: string) => void;
}) {
  return <div className="gw-preferences gw-university">
    <div className="gw-university-field" onFocus={event => event.currentTarget.scrollIntoView?.({ block: 'nearest' })}>
      <Label htmlFor="gw-university-email">University email</Label>
      <Input
        ref={ref}
        id="gw-university-email"
        type="email"
        inputMode="email"
        autoComplete="email"
        spellCheck="false"
        placeholder="name@university.edu"
        value={email}
        onChange={event => onChange(event.target.value)}
        aria-invalid={error ? 'true' : undefined}
        aria-describedby={error ? 'gw-university-error' : 'gw-university-note'}
      />
      <p id="gw-university-note" className="gw-preference-note" hidden={!!error}>
        {isDesktop()
          ? 'Optional. If you need to verify this address, open Settings in your browser.'
          : 'Optional. If we need to verify this address, we’ll email you a link.'}
      </p>
      <p id="gw-university-error" className="gw-university-error" role="alert">{error}</p>
    </div>
  </div>;
}

// The paper behind the paywall in the library demo: a real one, in a
// subscription journal, so the lock on it is true. The field colour is the
// taxonomy's, like every card in the app.
const LIBRARY_PAPER = {
  field: 'q-fin',
  title: 'The Pricing of Options and Corporate Liabilities',
  authors: 'Black & Scholes · Journal of Political Economy, 1973',
};

export function LibraryPreview({ stamp }: { stamp?: ReactNode }) {
  const field = CATEGORIES[LIBRARY_PAPER.field];
  return <div className="gw-library-preview" aria-hidden="true">
    <div className="gw-library">
      <div className="gw-library-paper" style={{ '--area-accent': field.gradient }}>
        <span className="gw-library-venue">{field.label}</span>
        <strong lang="en">{LIBRARY_PAPER.title}</strong>
        <span className="gw-library-authors">{LIBRARY_PAPER.authors}</span>
        <span className="gw-library-chip">
          <span><LockSimple size={11} weight="bold" />Closed access</span>
          <span><LockSimpleOpen size={11} weight="bold" />Via your library</span>
        </span>
        <span className="gw-demo-title" />
        <span className="gw-demo-title gw-demo-title--short" />
        {stamp}
      </div>
      <div className="gw-library-card">
        <span className="gw-library-card-head">
          <GraduationCap size={14} weight="fill" />
          <span>University library</span>
        </span>
        <span className="gw-library-card-name" />
        <span className="gw-library-card-name gw-library-card-name--short" />
        <span className="gw-library-card-foot">
          <span className="gw-library-card-bars" />
          <span className="gw-library-card-ok"><Check size={10} weight="bold" />Member</span>
        </span>
      </div>
    </div>
  </div>;
}
