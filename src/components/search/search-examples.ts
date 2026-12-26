import { BookOpenText } from '@phosphor-icons/react/dist/csr/BookOpenText';
import { Briefcase } from '@phosphor-icons/react/dist/csr/Briefcase';
import { FileText } from '@phosphor-icons/react/dist/csr/FileText';
import { Lightbulb } from '@phosphor-icons/react/dist/csr/Lightbulb';
import { Users } from '@phosphor-icons/react/dist/csr/Users';
import { InstitutionIcon } from '../ui/institution-icon.ts';

export const SUGGESTIONS = [
  { label: 'Cosmology', query: 'Cosmology', type: 'Topic', section: 'topics', description: 'Topics and areas', Icon: Lightbulb },
  { label: 'MIT', query: 'Massachusetts Institute of Technology', type: 'Institution', section: 'institutions', description: 'Universities and institutions', Icon: InstitutionIcon },
  { label: 'CRISPR Cas9', query: 'CRISPR Cas9', type: 'Papers', section: 'papers', description: 'Papers from OpenAlex, arXiv and OpenReview', Icon: FileText },
  { label: 'Geoffrey Hinton', query: 'Geoffrey Hinton', type: 'Author', section: 'authors', description: 'Authors by name or ORCID iD', Icon: Users },
  { label: 'Nature', query: 'Nature', type: 'Journal', section: 'journals', description: 'Journals by title', Icon: BookOpenText },
  { label: 'Human Brain Project', query: 'Human Brain Project', type: 'Project', section: 'projects', description: 'Research projects', Icon: Briefcase },
] as const;
