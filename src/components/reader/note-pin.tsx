import { Sparkle } from '@phosphor-icons/react/dist/csr/Sparkle';
import { User } from '@phosphor-icons/react/dist/csr/User';
import ScientificText from '../scientific-text.ts';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover.tsx';

export interface NotePinData { number: number; label: string; note: string; kind?: string; origin: string; where: string }

export default function NotePin({ number, label, note, kind, origin, where }: NotePinData) {
  return (
    <Popover>
      <PopoverTrigger
        render={(
          <button
            type="button"
            className="rd-pin"
            data-pin={number}
            aria-label={label}
            onKeyDown={(event) => event.stopPropagation()}
            onMouseUp={(event) => event.stopPropagation()}
          />
        )}
      />
      <PopoverContent side="top" align="center" className="rd-pin-pop">
        <p className="rd-pin-pop-note">
          <span className="rd-pin-pop-number">{number}</span>
          <ScientificText source="note">{note}</ScientificText>
        </p>
        <span className="rd-pin-pop-source">
          {kind === 'ai' ? <Sparkle size={13} aria-hidden="true" /> : <User size={13} aria-hidden="true" />}
          {origin} · {where}
        </span>
      </PopoverContent>
    </Popover>
  );
}
