import type { ReactNode, Ref } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Button } from '../../ui/button.tsx';
import { Label } from '../../ui/label.tsx';
import { Textarea } from '../../ui/textarea.tsx';
import { usePop } from './motion.ts';

type PromptInputProps = {
  ref: Ref<HTMLTextAreaElement>;
  modelMenu: ReactNode;
  id: string;
  value: string;
  maxLength: number;
  disabled: boolean;
  lock?: string | null;
  isGenerating: boolean;
  describedBy?: string;
  hint?: string;
  onValueChange: (value: string) => void;
  onSubmit: (value: string) => void;
  onStop: () => void;
};

// PaperTok owns the draft. It may keep it while a paper loads or another
// chat answers. Only an explicit Stop (or Escape in the panel) cancels.
export function PromptInput({ ref, modelMenu, id, value, maxLength, disabled, lock, isGenerating, describedBy,
  hint, onValueChange, onSubmit, onStop }: PromptInputProps) {
  const pop = usePop();
  return (
    <form className="orb-prompt" onSubmit={event => {
      event.preventDefault();
      if (isGenerating) onStop();
      else if (!disabled && value.trim()) onSubmit(value);
    }}>
      <Label htmlFor={id} className="visually-hidden">Message to your agent</Label>
      <Textarea
        ref={ref}
        id={id}
        className="ag-input"
        aria-describedby={describedBy}
        rows={1}
        value={value}
        maxLength={maxLength}
        readOnly={Boolean(lock)}
        placeholder={lock ?? 'Ask about this paper…'}
        onChange={event => onValueChange(event.target.value)}
        onKeyDown={event => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          event.preventDefault();
          if (!isGenerating) onSubmit(value);
        }}
      />
      {modelMenu}
      <Button
        className="orb-send"
        type="submit"
        size="icon-sm"
        aria-label={isGenerating ? 'Stop' : 'Send'}
        title={isGenerating ? 'Stop (Esc)' : hint ?? 'Send'}
        disabled={!isGenerating && (!value.trim() || disabled)}
        focusableWhenDisabled
      >
        <AnimatePresence initial={false}>
          {isGenerating ? (
            <motion.svg aria-hidden="true" key="stop" viewBox="0 0 16 16" {...pop}>
              <rect x="3.5" y="3.5" width="9" height="9" rx="2" fill="currentColor" />
            </motion.svg>
          ) : (
            <motion.svg aria-hidden="true" key="send" viewBox="0 0 16 16" {...pop}>
              <path d="M8 13V3M3.5 7.5L8 3l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
            </motion.svg>
          )}
        </AnimatePresence>
      </Button>
    </form>
  );
}
