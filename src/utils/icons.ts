import type { Icon } from '@phosphor-icons/react/lib';
import { Atom } from '@phosphor-icons/react/dist/csr/Atom';
import { BookOpen } from '@phosphor-icons/react/dist/csr/BookOpen';
import { Dna } from '@phosphor-icons/react/dist/csr/Dna';
import { Eye } from '@phosphor-icons/react/dist/csr/Eye';
import { Fire } from '@phosphor-icons/react/dist/csr/Fire';
import { Flask } from '@phosphor-icons/react/dist/csr/Flask';
import { Folder } from '@phosphor-icons/react/dist/csr/Folder';
import { Heart } from '@phosphor-icons/react/dist/csr/Heart';
import { Lightbulb } from '@phosphor-icons/react/dist/csr/Lightbulb';
import { Microscope } from '@phosphor-icons/react/dist/csr/Microscope';
import { Star } from '@phosphor-icons/react/dist/csr/Star';
import { Target } from '@phosphor-icons/react/dist/csr/Target';

// The keys are the icon names stored on each list in Firestore, so they keep
// the names they were saved under even where the glyph behind them changed
// library (FlaskConical and Flame were Lucide's names).
export const ICONS: Record<string, Icon> = {
  Folder, Star, Microscope, FlaskConical: Flask, BookOpen, Target, Lightbulb, Dna, Atom, Flame: Fire, Heart, Eye
};

export const getIcon = (nameOrEmoji: string) => {
  if (ICONS[nameOrEmoji]) return ICONS[nameOrEmoji];
  
  // Backwards compatibility with emojis already in database
  const emojiMap: Record<string, Icon> = {
    '📂': Folder, '⭐': Star, '🔬': Microscope, '🧪': Flask, 
    '📚': BookOpen, '🎯': Target, '💡': Lightbulb, '🧬': Dna, 
    '⚛️': Atom, '🔥': Fire, '❤️': Heart
  };
  return emojiMap[nameOrEmoji] || Folder;
};

export const AVAILABLE_ICONS = ['Folder', 'Star', 'Microscope', 'FlaskConical', 'BookOpen', 'Target', 'Lightbulb', 'Dna', 'Atom', 'Flame'];
