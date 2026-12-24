import { Bank, Buildings } from '@phosphor-icons/react';
import { isDesktop } from '../../services/desktop.ts';

/** Match the institution mark in the title, picker and affiliations without changing the web icon. */
export const InstitutionIcon = isDesktop() ? Bank : Buildings;
