import { BookOpen } from '@phosphor-icons/react/dist/csr/BookOpen';
import { Flask } from '@phosphor-icons/react/dist/csr/Flask';
import { GraduationCap } from '@phosphor-icons/react/dist/csr/GraduationCap';

export const LEVEL_DETAILS = {
  beginner: {
    label: 'Beginner',
    description: 'Clear language and context from first principles',
    Icon: BookOpen,
  },
  university: {
    label: 'University',
    description: 'Academic rigor without assuming specialization',
    Icon: GraduationCap,
  },
  researcher: {
    label: 'Researcher',
    description: 'Methods, limitations, and technical detail',
    Icon: Flask,
  },
};
