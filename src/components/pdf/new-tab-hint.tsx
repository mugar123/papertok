import { externalLinkDestination } from '../../services/desktop.ts';

export function NewTabHint() {
  return <span className="visually-hidden">{` (opens ${externalLinkDestination()})`}</span>;
}
