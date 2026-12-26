import type { LinkedInstitution } from '../../services/institution-service.ts';
import { GraduationCap } from '@phosphor-icons/react/dist/csr/GraduationCap';
import { institutionLabel } from '../../services/institution-service.ts';
import './institution.css';

/**
 * The institution beside a name. The acronym is what shows; the full name is
 * read out, so a screen reader hears "Institution: Universidad de Salamanca"
 * rather than four letters.
 */
export default function InstitutionPill({ institution, className = '' }: { institution?: LinkedInstitution | null; className?: string }) {
  if (!institution) return null;
  const label = institutionLabel(institution);
  return (
    <span className={`institution-pill ${className}`.trim()} title={institution.name}>
      <GraduationCap size={12} weight="bold" aria-hidden="true" />
      <span className="sr-only">{'Institution: '}{institution.name}</span>
      <span aria-hidden={label !== institution.name ? 'true' : undefined}>{label}</span>
    </span>
  );
}
