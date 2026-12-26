import { InstagramLogo } from '@phosphor-icons/react/dist/csr/InstagramLogo';
import { LinkedinLogo } from '@phosphor-icons/react/dist/csr/LinkedinLogo';
import { RedditLogo } from '@phosphor-icons/react/dist/csr/RedditLogo';
import { WhatsappLogo } from '@phosphor-icons/react/dist/csr/WhatsappLogo';
import { XLogo } from '@phosphor-icons/react/dist/csr/XLogo';
import { toast } from 'sonner';
import { copyText } from '../../utils/clipboard.ts';
import { actionStart, afterOverlaysSince, confirmCopy, sameAccount, toastError, type ActionStart } from '../ui/toast.ts';

export type Shared = (method: string) => void;
type ShareData = { text: string; url: string };

const enc = encodeURIComponent;

export const NETWORKS = [
  { id: 'x', name: 'X', Icon: XLogo, href: ({ text, url }: ShareData) => `https://twitter.com/intent/tweet?text=${enc(text)}&url=${enc(url)}` },
  { id: 'reddit', name: 'Reddit', Icon: RedditLogo, href: ({ text, url }: ShareData) => `https://www.reddit.com/submit?url=${enc(url)}&title=${enc(text)}` },
  { id: 'linkedin', name: 'LinkedIn', Icon: LinkedinLogo, href: ({ url }: ShareData) => `https://www.linkedin.com/sharing/share-offsite/?url=${enc(url)}` },
  { id: 'whatsapp', name: 'WhatsApp', Icon: WhatsappLogo, href: ({ text, url }: ShareData) => `https://wa.me/?text=${enc(`${text} ${url}`)}` },
  { id: 'instagram', name: 'Instagram', Icon: InstagramLogo, href: null },
];

export const INSTAGRAM_NOTE = 'Link copied. Paste it in your Instagram story or bio.';

let latestCopy: ActionStart | undefined;
let copyNotice: { id: string | number; copied: boolean } | undefined;

function clearCopyError() {
  if (!copyNotice || copyNotice.copied) return;
  toast.dismiss(copyNotice.id);
  copyNotice = undefined;
}

export async function copyLink({ url, onShared, method, message, modal = false }: { url: string; onShared?: Shared; method: string; message: string; modal?: boolean }) {
  const startedAt = actionStart({ leaving: Number(modal) });
  latestCopy = startedAt;
  clearCopyError();
  try {
    await copyText(url);
  } catch (error) {
    console.error('Could not copy the link', error);
    afterOverlaysSince(startedAt, () => {
      if (latestCopy !== startedAt) return;
      if (copyNotice) toast.dismiss(copyNotice.id);
      copyNotice = { id: toastError('Could not copy the link'), copied: false };
    });
    return;
  }
  if (!sameAccount(startedAt)) return;
  onShared?.(method);
  if (latestCopy === startedAt) {
    clearCopyError();
    copyNotice = { id: confirmCopy(message), copied: true };
  }
}
