import { useEffect, useId, useRef, useState } from 'react';
import type { AuthorPortraitIdentity } from '../../models/author-portrait.ts';
import { useAuth } from '../../context/auth-context.tsx';
import { orcidFromOpenAlexIds } from '../../services/wiki-service.ts';
import { loadAuthorPortrait } from '../../services/author-portrait-service.ts';
import { saveAuthorPortrait } from '../../services/author-portrait-upload-service.ts';
import { portraitCrop } from '../../utils/portrait-crop.ts';
import { Button } from '../ui/button.tsx';
import { Checkbox } from '../ui/checkbox.tsx';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog.tsx';
import { actionStart, sameAccount, toastError, toastForAccount } from '../ui/toast.ts';
import './author-portrait-editor.css';

function Editor({ identity, name, orcid }: {
  identity: AuthorPortraitIdentity; name: string; orcid: string;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const selection = useRef(0);
  const [open, setOpen] = useState(false);
  const [bitmap, setBitmap] = useState<ImageBitmap | null>(null);
  const [zoom, setZoom] = useState(1);
  const [horizontal, setHorizontal] = useState(0.5);
  const [vertical, setVertical] = useState(0.5);
  const [permission, setPermission] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => () => { bitmap?.close(); }, [bitmap]);
  useEffect(() => () => { selection.current += 1; }, []);
  useEffect(() => {
    if (!bitmap || !canvas.current) return;
    const crop = portraitCrop(bitmap.width, bitmap.height, zoom, horizontal, vertical);
    canvas.current.width = crop.output;
    canvas.current.height = crop.output;
    canvas.current.getContext('2d')?.drawImage(bitmap, crop.x, crop.y, crop.side, crop.side, 0, 0, crop.output, crop.output);
  }, [bitmap, zoom, horizontal, vertical, open]);

  async function choose(file?: File) {
    if (!file) return;
    const request = ++selection.current;
    setError(''); setPermission(false); setBitmap(null);
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 10 * 1024 * 1024) {
      setError('Choose a PNG, JPEG or WebP photo smaller than 10 MB.'); return;
    }
    try {
      const image = await createImageBitmap(file);
      if (request !== selection.current) { image.close(); return; }
      if (image.width < 144 || image.height < 144 || image.width > 12000 || image.height > 12000) {
        image.close(); throw new Error('Choose a photo between 144 and 12,000 pixels wide and tall.');
      }
      setZoom(1); setHorizontal(0.5); setVertical(0.5); setBitmap(image);
    } catch (failure) { if (request === selection.current) setError(failure instanceof Error ? failure.message : 'Could not open this photo.'); }
  }

  async function save(remove = false) {
    if (busy || (!remove && (!bitmap || !permission))) return;
    const startedAt = actionStart();
    const request = selection.current;
    setBusy(true); setError('');
    try {
      let photo: Blob | null = null;
      if (!remove) {
        const element = canvas.current;
        if (!element) { setError('Choose a photo first.'); return; }
        photo = await new Promise<Blob | null>(resolve => element.toBlob(resolve, 'image/jpeg', 0.88));
        if (request !== selection.current || !sameAccount(startedAt)) return;
        if (!photo) { setError('Could not prepare this photo.'); return; }
        if (photo.size > 262144) { setError('This photo is too large. Choose a smaller image.'); return; }
      }
      await saveAuthorPortrait(identity, orcid, photo);
      if (!sameAccount(startedAt)) return;
      await loadAuthorPortrait(identity);
      if (request !== selection.current || !sameAccount(startedAt)) return;
      toastForAccount(startedAt, remove ? 'Your uploaded photo was removed.' : 'Your photo is now public.', { type: 'success' });
      setBitmap(null); setPermission(false);
    } catch (failure) {
      if (request === selection.current) toastError(failure instanceof Error ? failure.message : 'Could not save your photo.', { startedAt });
    } finally { setBusy(false); }
  }

  return <Dialog open={open} onOpenChange={next => {
    setOpen(next);
    if (!next) { selection.current += 1; setBitmap(null); setPermission(false); }
  }}>
    <Button ref={trigger} variant="ghost" size="sm" onClick={() => setOpen(true)}>Edit your photo</Button>
    <DialogContent className="portrait-editor" finalFocus={trigger}>
      <DialogTitle>Profile photo</DialogTitle>
      <DialogDescription>Choose a photo of yourself for {name}. It will appear publicly on your author profile and papers.</DialogDescription>
      <label className="portrait-editor-file" htmlFor={`${id}-file`}>Choose photo
        <input id={`${id}-file`} type="file" accept="image/png,image/jpeg,image/webp" disabled={busy} aria-describedby={error ? `${id}-error` : undefined}
          onChange={event => { void choose(event.target.files?.[0]); }} />
      </label>
      {bitmap && <>
        <canvas ref={canvas} className="portrait-editor-preview" role="img" aria-label="Preview of your cropped profile photo" />
        <label>Zoom<input type="range" min="1" max={Math.min(3, Math.min(bitmap.width, bitmap.height) / 144)} step="0.01" value={zoom} disabled={busy} onChange={event => setZoom(Number(event.target.value))} /></label>
        <label>Horizontal position<input type="range" min="0" max="1" step="0.01" value={horizontal} disabled={busy} onChange={event => setHorizontal(Number(event.target.value))} /></label>
        <label>Vertical position<input type="range" min="0" max="1" step="0.01" value={vertical} disabled={busy} onChange={event => setVertical(Number(event.target.value))} /></label>
        <label className="portrait-editor-permission" htmlFor={`${id}-permission`}>
          <Checkbox id={`${id}-permission`} checked={permission} disabled={busy} onCheckedChange={setPermission} />
          <span>This is a photo of me, and I have permission to publish it on PaperTok.</span>
        </label>
      </>}
      {error && <p id={`${id}-error`} role="alert">{error}</p>}
      <p role="status" aria-live="polite">{busy ? 'Saving photo…' : ''}</p>
      <div className="portrait-editor-actions">
        <Button variant="outline" disabled={busy} onClick={() => { void save(true); }}>Remove uploaded photo</Button>
        <Button disabled={busy || !bitmap || !permission} onClick={() => { void save(); }}>Publish photo</Button>
      </div>
    </DialogContent>
  </Dialog>;
}

export function AuthorPortraitEditor(props: { identity: AuthorPortraitIdentity; name: string }) {
  const { user, orcid } = useAuth();
  const authorOrcid = orcidFromOpenAlexIds(props.identity.ids) || orcidFromOpenAlexIds({ orcid: props.identity.orcid });
  if (!user || orcid?.host !== 'orcid.org' || orcid.id !== authorOrcid) return null;
  return <Editor key={`${user.uid}:${orcid.id}`} {...props} orcid={orcid.id} />;
}
