import { useId, useState, type FormEvent } from 'react';
import { CheckCircle } from '@phosphor-icons/react/dist/csr/CheckCircle';
import { Warning } from '@phosphor-icons/react/dist/csr/Warning';
import { dispatchPublicRelease, type ReleasesOverview } from '../../services/developer-releases-service.ts';
import { Button } from '../ui/button.tsx';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog.tsx';
import { ExternalLinkIcon } from '../ui/external-link-icon.tsx';
import { Input } from '../ui/input.tsx';
import { Label } from '../ui/label.tsx';
import { Textarea } from '../ui/textarea.tsx';
import { actionStart, toastForAccount } from '../ui/toast.ts';
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group.tsx';
import {
  changeReference, CI_LABELS, nextVersions, notesProblem, releasesErrorMessage, VERSION_STEPS, versionProblem, type VersionStep,
} from './developer-releases-helpers.ts';

const STEP_NAMES: Record<VersionStep, string> = { patch: 'Patch', minor: 'Minor', major: 'Major' };

/**
 * The last look before a public release: its version, what the checks say, every
 * change it carries and the notes people will read. It stays mounted while closed, so
 * a draft of the notes outlives an Escape.
 */
export default function ReleaseDispatchDialog({ open, onOpenChange, overview, blocker, onDispatched, onFailed }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  overview: ReleasesOverview;
  /** Why nothing can be published now, or null. It can appear while the dialog is open. */
  blocker: string | null;
  onDispatched: (dispatch: NonNullable<ReleasesOverview['lastDispatch']>) => void;
  onFailed: () => void;
}) {
  const id = useId();
  const [choice, setChoice] = useState<VersionStep | 'custom'>('patch');
  const [custom, setCustom] = useState('');
  const [confirmText, setConfirmText] = useState('');
  // Null until edited, so the suggestion keeps up with main.
  const [draft, setDraft] = useState<string | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const { latestStable, pending, mainCi } = overview;
  const latest = latestStable?.version ?? null;
  const steps = nextVersions(latest);
  const version = choice === 'custom' ? custom.trim() : steps[choice];
  const versionError = versionProblem(version, latest);
  const notes = draft ?? pending.suggestedReleaseNotes;
  const notesError = notesProblem(notes);
  const confirmed = confirmText.trim() === version && !versionError;
  const ready = !blocker && !versionError && !notesError && confirmed && !publishing;

  const changeOpen = (next: boolean) => {
    if (publishing) return;
    setFailure(null);
    if (!next) setConfirmText('');
    onOpenChange(next);
  };

  const publish = async () => {
    const startedAt = actionStart();
    setPublishing(true);
    setFailure(null);
    try {
      const dispatch = await dispatchPublicRelease({
        version,
        confirmVersion: confirmText.trim(),
        releaseNotes: notes.trim(),
        headSha: pending.headSha,
      });
      setChoice('patch');
      setCustom('');
      setConfirmText('');
      setDraft(null);
      onOpenChange(false);
      onDispatched(dispatch);
      toastForAccount(startedAt, `Public release ${version} has started`, {
        type: 'success', description: 'People get it when every system has been built.',
      });
    } catch (error) {
      setFailure(releasesErrorMessage(error, true));
      onFailed();
    } finally {
      setPublishing(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (ready) void publish();
  };

  const typed = choice === 'custom' && custom.trim() !== '';
  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent className="rel-dispatch" closeLabel="Close without publishing">
        <form onSubmit={submit}>
          <header>
            <DialogTitle>Prepare public release</DialogTitle>
            <DialogDescription>
              {latest ? `People have ${latest} now. This replaces it for everyone.` : 'This is the first version everyone can download.'}
            </DialogDescription>
          </header>

          <div className="rel-dispatch-body">
            <section aria-labelledby={`${id}-version`}>
              <h3 id={`${id}-version`}>Version</h3>
              <ToggleGroup className="rel-segments" aria-labelledby={`${id}-version`} disabled={publishing} value={[choice]}
                onValueChange={([next]) => { if (next) setChoice(next as VersionStep | 'custom'); }}>
                {VERSION_STEPS.map(step => (
                  <ToggleGroupItem key={step} value={step}>{STEP_NAMES[step]} <span className="rel-code">{steps[step]}</span></ToggleGroupItem>
                ))}
                <ToggleGroupItem value="custom">Custom</ToggleGroupItem>
              </ToggleGroup>
              {choice === 'custom' && (
                <div className="rel-field">
                  <Label htmlFor={`${id}-custom`}>Custom version</Label>
                  <Input id={`${id}-custom`} className="rel-code" value={custom} disabled={publishing} placeholder={steps.minor}
                    autoComplete="off" spellCheck={false} inputMode="decimal" aria-invalid={typed && versionError !== null}
                    aria-describedby={`${id}-custom-help`} onChange={event => setCustom(event.target.value)} />
                  <p id={`${id}-custom-help`} className={typed && versionError ? 'rel-problem' : 'rel-hint'} aria-live="polite">
                    {versionError ?? `${version} comes after ${latest ?? 'nothing published yet'}.`}
                  </p>
                </div>
              )}
            </section>

            <section aria-labelledby={`${id}-before`}>
              <h3 id={`${id}-before`}>Before it goes out</h3>
              <ul className="rel-preflight">
                <li data-tone={mainCi.status === 'passing' ? 'good' : 'warning'} role={mainCi.status === 'failing' ? 'alert' : undefined}>
                  {mainCi.status === 'passing' ? <CheckCircle size={16} aria-hidden="true" /> : <Warning size={16} aria-hidden="true" />}
                  <span>
                    {CI_LABELS[mainCi.status]}.{' '}
                    {mainCi.status === 'failing' && 'Publishing now can send that failure to everyone. '}
                    {mainCi.htmlUrl && <a href={mainCi.htmlUrl} target="_blank" rel="noreferrer">See the checks <ExternalLinkIcon size={12} /></a>}
                  </span>
                </li>
                <li data-tone="good">
                  <CheckCircle size={16} aria-hidden="true" />
                  <span>It will be built for macOS, Windows and Linux.</span>
                </li>
                <li data-tone={blocker ? 'warning' : 'good'}>
                  {blocker ? <Warning size={16} aria-hidden="true" /> : <CheckCircle size={16} aria-hidden="true" />}
                  <span>{blocker ?? 'No other public release is under way.'}</span>
                </li>
              </ul>
            </section>

            <section aria-labelledby={`${id}-changes`}>
              <h3 id={`${id}-changes`}>Included changes <span className="rel-count">{pending.changes.length}</span></h3>
              {/* The list scrolls on its own, so the keyboard has to be able to land on it. */}
              <div className="rel-included" role="region" aria-labelledby={`${id}-changes`} tabIndex={0}>
                <ul>
                  {pending.changes.map(change => (
                    <li key={`${change.number}-${change.sha}`}>
                      <span className="rel-code">{changeReference(change)}</span>
                      <span>{change.title}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </section>

            <section>
              <Label htmlFor={`${id}-notes`}>Release notes</Label>
              <Textarea id={`${id}-notes`} value={notes} disabled={publishing} aria-invalid={notesError !== null}
                aria-describedby={`${id}-notes-help`} onChange={event => setDraft(event.target.value)} />
              <p id={`${id}-notes-help`} className={notesError ? 'rel-problem' : 'rel-hint'} aria-live="polite">
                {notesError ?? 'Published with the GitHub release.'}
              </p>
            </section>

            <section>
              <Label htmlFor={`${id}-confirm`}>Confirm version ({versionError ? 'enter a valid version first' : version})</Label>
              <Input id={`${id}-confirm`} className="rel-code" value={confirmText} disabled={publishing || versionError !== null}
                placeholder={versionError ? '' : version} autoComplete="off" spellCheck={false}
                onChange={event => setConfirmText(event.target.value)} />
              <p className="rel-hint">Type the version number to enable publishing to everyone.</p>
            </section>
          </div>

          <footer>
            {failure && <p className="rel-problem" role="alert">{failure}</p>}
            <Button variant="outline" size="sm" disabled={publishing} focusableWhenDisabled onClick={() => changeOpen(false)}>Cancel</Button>
            <Button type="submit" size="sm" disabled={!ready} focusableWhenDisabled>
              {publishing ? 'Starting the release…' : versionError ? 'Publish to everyone' : `Publish v${version} to everyone`}
            </Button>
          </footer>
        </form>
      </DialogContent>
    </Dialog>
  );
}
