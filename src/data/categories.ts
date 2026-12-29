/**
 * PaperTok — the category taxonomy as the interface uses it: every area of
 * `category-taxonomy.ts` with its icon attached.
 *
 * The records and the lookups live in `category-taxonomy.ts`, which imports
 * nothing, so the Worker can resolve a paper's field without pulling React and
 * the icon set into its bundle. Everything the interface imported from here
 * still comes from here.
 */

import { Atom } from '@phosphor-icons/react/dist/csr/Atom';
import { Brain } from '@phosphor-icons/react/dist/csr/Brain';
import { Building } from '@phosphor-icons/react/dist/csr/Building';
import { Calculator } from '@phosphor-icons/react/dist/csr/Calculator';
import { ChartBar } from '@phosphor-icons/react/dist/csr/ChartBar';
import { CurrencyCircleDollar } from '@phosphor-icons/react/dist/csr/CurrencyCircleDollar';
import { Dna } from '@phosphor-icons/react/dist/csr/Dna';
import { Flask } from '@phosphor-icons/react/dist/csr/Flask';
import { Gear } from '@phosphor-icons/react/dist/csr/Gear';
import { Heartbeat } from '@phosphor-icons/react/dist/csr/Heartbeat';
import { Lightning } from '@phosphor-icons/react/dist/csr/Lightning';
import { Monitor } from '@phosphor-icons/react/dist/csr/Monitor';
import { TestTube } from '@phosphor-icons/react/dist/csr/TestTube';
import { TrendUp } from '@phosphor-icons/react/dist/csr/TrendUp';
import { CATEGORIES as AREAS } from './category-taxonomy.ts';

const AREA_ICONS: Record<string, typeof Atom> = {
  physics: Atom,
  cs: Monitor,
  ai: Brain,
  math: Calculator,
  stat: ChartBar,
  econ: TrendUp,
  'q-fin': CurrencyCircleDollar,
  eess: Lightning,
  mech: Gear,
  civil: Building,
  chemeng: Flask,
  med: Heartbeat,
  bio: Dna,
  chem: TestTube,
};

export const CATEGORIES = Object.fromEntries(
  Object.entries(AREAS).map(([key, area]) => [key, { ...area, icon: AREA_ICONS[key] }]),
);

export {
  getAllLeafCategories,
  getAreaLeaves,
  getCategoryArea,
  getCategoryLabel,
} from './category-taxonomy.ts';

