import type { Ref } from 'react';
import { ChatCircle } from '@phosphor-icons/react/dist/csr/ChatCircle';
import { desktopShortcut, platformKeys } from '../../services/desktop.ts';
import { Button } from '../ui/button.tsx';

/** The reader's own agent, as the viewer hands it to a view that hides the reading dock. */
export type AgentToggle = {
  id: string;
  open: boolean;
  /** The keyboard or the shortcut moved the panel last: it came or went at once, and so does what moves with it. */
  instant: boolean;
  onToggle: (withPointer: boolean) => void;
};

/**
 * The agent's chat button, as the reading dock has it (reading-dock.tsx), for the editor's bar and
 * the bar of the reader's own version, where the dock is hidden. ⌘J does the same anywhere.
 */
export function AgentChatButton({ agent, ref }: { agent: AgentToggle; ref?: Ref<HTMLButtonElement> }) {
  return (
    <Button ref={ref} variant="ghost" size="icon-sm" aria-pressed={agent.open} aria-controls={agent.id} aria-keyshortcuts={platformKeys('Meta+J')} aria-label="Agent chat" title={`${agent.open ? 'Hide agent chat' : 'Agent chat'} (${desktopShortcut('⌘J')})`} onClick={event => agent.onToggle(event.detail > 0)}>
      {/* A press made with the keyboard has no detail: only the pointer plays the chat's arrival. */}
      <ChatCircle size={18} weight={agent.open ? 'fill' : 'regular'} aria-hidden="true" />
    </Button>
  );
}
