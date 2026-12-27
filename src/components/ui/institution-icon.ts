import { Bank } from '@phosphor-icons/react/dist/csr/Bank';
import { Buildings } from '@phosphor-icons/react/dist/csr/Buildings';
import { isDesktop } from '../../services/desktop.ts';

/** Match the institution mark in the title, picker and affiliations without changing the web icon. */
export const InstitutionIcon = isDesktop() ? Bank : Buildings;
