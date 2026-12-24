import type { PaperInstitution } from '../models/paper.ts';
import type { OpenAlexInstitution } from './adapters/open-alex-types.ts';
import { matchRorAffiliation, normalizeRorId } from './ror-service.ts';
import { normalizeSearchText } from '../utils/search-relevance.ts';

const PRIMARY_ORGANIZATION = /\b(?:(?:universi|institut|istitut|hochschul|politecnic|polytechni|akademi)\w*|college|colegio|academy|academia|academie|hospital|hospitals|hopital|klinikum|krankenhaus)\b|大学|大學|学院|學院|研究所|研究院|病院|医院|醫院|대학교|대학|연구원/u;
const ORGANIZATION_UNIT = /\b(?:(?:laborat)\w*|school|escuela|escola|ecole|schule|center|centre|centro|zentrum|observatory|observatorio|observatoire|museum|museo|musee|foundation|fundacion|fondation|stiftung)\b/u;
// Organizations that contain institutes and laboratories, so a name before them may be one of their units.
const PARENT_ORGANIZATION = /\b(?:universi\w*|academy|academia|academie|akademi\w*)\b|大学|大學|대학교|대학/u;
// Organizations in their own right as far as their words say, unlike a department, a school or a laboratory.
const STANDALONE_UNIT = /\b(?:center|centre|centro|zentrum|observatory|observatorio|observatoire|museum|museo|musee|foundation|fundacion|fondation|stiftung)\b/u;
const HOSPITAL = /\b(?:hospitals?|hopital|hopitaux|\w*klinik\w*|krankenhaus|clinics?|clinique|clinica|\w*spital|ziekenhuis|universitatsmedizin|medical cent(?:er|re))\b|病院|医院|醫院/u;
const STREET = /\b(?:road|rd|street|avenue|ave|drive|lane|boulevard|blvd|rue|calle|avenida|via|viale|chemin|strasse|platz|weg|allee|gasse)\b/u;
const CAMPUS = /\b(?:campus|branch|satellite|antenne|sede|standort|zweigstelle|filiale)\b/u;
const DEPARTMENT = /\b(?:department|departamento|departement|faculty|facultad|faculte|facultat|abteilung|fakultat)\b/u;
// Parts of an organization that can precede it in a byline without being a second organization.
const INTERNAL_UNIT = /\b(?:department|departamento|departement|dept|faculty|facultad|faculte|facultat|abteilung|fakultat|group|division|section|unit|team|chair|program|programme|school|escuela|escola|ecole|schule|laborat\w*|lab)\b/u;
const ADDRESS_WORD = /\b(?:campus|complex|building|bldg|road|rd|street|avenue|ave|drive|lane|boulevard|blvd|floor|block|sector|district|box|no|rue|calle|avenida|via|viale|chemin|strasse|platz|weg|allee|gasse)\b/u;
// Commas, brackets, bars and spaced dashes end a clause; a name never continues across them.
const CLAUSE_BREAK = /[,()[\]{}|]|\s[-‐‑–—]|[-‐‑–—]\s|[–—]/u;
const CONNECTORS = new Set(['and', 'at']);
const LEGAL_FORM = /^(?:inc|incorporated|ltd|limited|llc|plc|gmbh|corp|corporation|co|company|ag|sa|bv|nv|srl|pty)$/u;
// A name a place may complete: "University of California, Berkeley".
const QUALIFIED_NAME = /\b(?:of|de|del|della|di|du|des|der|da|do)\b/u;
// Regions ROR records on their own that authors also write as part of a larger country ("Hong Kong, China").
const COUNTRY_ALSO = new Map([['HK', 'CN'], ['MO', 'CN']]);
const COUNTRY_ALIASES: Record<string, string[]> = {
  US: ['usa', 'u s a', 'us', 'u s', 'united states of america'],
  GB: ['uk', 'u k', 'great britain', 'england', 'scotland', 'wales', 'northern ireland'],
  CN: ['p r china', 'pr china', 'prc', 'p r c', 'people s republic of china', 'peoples republic of china', 'mainland china'],
  KR: ['republic of korea', 'korea', 's korea'],
  RU: ['russian federation'],
  NL: ['the netherlands'],
  CZ: ['czech republic'],
  TR: ['turkey', 'turkiye'],
  VN: ['viet nam'],
  HK: ['hong kong', 'hong kong sar'],
  MO: ['macau', 'macao', 'macao sar'],
  TW: ['taiwan r o c', 'r o c'],
  AE: ['uae'],
  IR: ['islamic republic of iran'],
};
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_LIMIT = 100;
const MAX_CLAUSES = 3;
const MAX_ACTIVE = 3;
const MAX_WAITING = 20;

type CachedResolution = { institutions: PaperInstitution[]; at: number };
type Candidate = OpenAlexInstitution;
type Occurrence = { start: number; end: number; candidate: Candidate; follower?: number; leader?: number };
const cache = new Map<string, CachedResolution>();
const requests = new Map<string, Promise<PaperInstitution[]>>();
const waiting: Array<() => void> = [];
let active = 0;
let countryCodes: Map<string, string> | undefined;

function words(value: unknown) {
  return normalizeSearchText(String(value ?? '').replaceAll('&', ' and ').replaceAll('@', ' at ')).split(' ').filter(Boolean);
}

function addressText(value: string) {
  const tokens = normalizeSearchText(value).split(' ');
  const postal = (word: string) => /^(?:\d{3,10}|[a-z]\d[a-z]\d[a-z]\d|[a-z]{1,2}\d[a-z\d]?\d[a-z]{2})$/u.test(word);
  return tokens.filter((word, index) => !postal(word)
    && !(index > 0 && postal(tokens[index - 1] + word))
    && !(index + 1 < tokens.length && postal(word + tokens[index + 1]))).join(' ');
}

/** The ISO region a clause names on its own, ignoring postal codes ("Canada H1A 2B3", "P. R. China"). */
function countryCode(clause: string) {
  if (!countryCodes) {
    countryCodes = new Map();
    const names = ['en', 'fr', 'es', 'de'].map(locale => new Intl.DisplayNames([locale], { type: 'region', fallback: 'none' }));
    for (let first = 65; first <= 90; first += 1) {
      for (let second = 65; second <= 90; second += 1) {
        // Deprecated codes such as UK name the same country as their canonical region.
        const code = new Intl.Locale(`und-${String.fromCharCode(first, second)}`).region!;
        if (/^(?:EU|EZ|UN|ZZ|Q[M-Z]|X[A-Z])$/u.test(code) && code !== 'XK') continue;
        for (const language of names) {
          const name = language.of(code);
          if (name && name !== code) countryCodes.set(normalizeSearchText(name), code);
        }
      }
    }
    for (const [code, aliases] of Object.entries(COUNTRY_ALIASES)) for (const alias of aliases) countryCodes.set(alias, code);
  }
  return countryCodes.get(addressText(clause));
}

// Require both a house number and a street designator: a place name alone can be an institution.
function isNumberedStreet(clause: string) {
  const text = normalizeSearchText(clause);
  const numberFirst = /^\d+[a-z]? (.+)$/u.exec(text);
  const numberLast = /^(.+) \d+[a-z]?$/u.exec(text);
  const streetName = numberFirst?.[1] ?? numberLast?.[1];
  if (!streetName) return false;
  return / (?:road|rd|street|st|avenue|ave|drive|dr|lane|ln|boulevard|blvd|way|court|ct|place|pl|terrace|terr|circle|cir|parkway|pkwy)(?: \d+[a-z]?)?$/u.test(streetName)
    || /^(?:rue|avenue|boulevard|chemin|calle|avenida|via|viale) .+/u.test(streetName)
    || /(?:strasse|straße)$/u.test(streetName);
}

function brandClause(clauses: string[]) {
  const first = clauses.findIndex(clause => !DEPARTMENT.test(normalizeSearchText(clause)));
  if (first < 0 || clauses.length - first !== 3) return null;
  const name = normalizeSearchText(clauses[first]);
  if (isNumberedStreet(clauses[first]) || PRIMARY_ORGANIZATION.test(name) || ORGANIZATION_UNIT.test(name)
    || clauses.slice(0, first + 1).some(clause => CAMPUS.test(normalizeSearchText(clause)))
    || clauses.slice(0, first).some(clause => PRIMARY_ORGANIZATION.test(normalizeSearchText(clause))
      || ORGANIZATION_UNIT.test(normalizeSearchText(clause)) || /\s+at\s+|\s*@\s*/iu.test(clause))) return null;
  return { name: clauses[first], context: clauses.slice(first + 1) };
}

// A keyword-free name followed by exactly a postal city and a country.
function brandDisplayName(affiliation: string, clauses: string[]) {
  if (clauses.length !== 3 || clauses.some(clause => CAMPUS.test(normalizeSearchText(clause)))) return affiliation;
  const brand = brandClause(clauses);
  if (!brand || brand.context.some(clause => {
    const text = normalizeSearchText(clause);
    return PRIMARY_ORGANIZATION.test(text) || ORGANIZATION_UNIT.test(text) || DEPARTMENT.test(text);
  })) return affiliation;
  // A postal token separates a location from a possible second organization.
  const city = addressText(brand.context[0]);
  if (!city || city === normalizeSearchText(brand.context[0])) return affiliation;
  if (!countryCode(brand.context[1])) return affiliation;
  return brand.name;
}

function isStreetAddress(clause: string) {
  const text = normalizeSearchText(clause);
  return ADDRESS_WORD.test(text) || isNumberedStreet(clause) || /^\d+ /u.test(text);
}

/**
 * A source excerpt for display, never evidence for a profile link: the one organization
 * clause, without the units before it and the address after it. Anything else is returned unchanged.
 */
export function affiliationDisplayName(affiliation: string): string {
  if (!affiliation.trim() || affiliation.length > 1000 || /[;\n]/u.test(affiliation)) return affiliation;
  const clauses = affiliation.split(',').map(clause => clause.trim()).filter(Boolean);
  const organizations = clauses.flatMap((clause, index) => PRIMARY_ORGANIZATION.test(normalizeSearchText(clause)) ? [index] : []);
  if (!organizations.length) return brandDisplayName(affiliation, clauses);
  const index = organizations[0];
  const before = clauses.slice(0, index);
  const after = clauses.slice(index + 1);
  if (!before.length && !after.length) return affiliation;
  if (before.some(clause => !INTERNAL_UNIT.test(normalizeSearchText(clause)))) return affiliation;
  // After the organization, only addresses and places; another organization keeps the whole string.
  if (after.some(clause => PRIMARY_ORGANIZATION.test(normalizeSearchText(clause)) && !isStreetAddress(clause))) return affiliation;
  // "Physics at Example University"; a name with an "at" of its own ("University of Texas at Austin") is kept whole.
  const [unit, named, ...more] = clauses[index].split(/\s+at\s+|\s*@\s*/u);
  const name = named && !more.length && INTERNAL_UNIT.test(normalizeSearchText(unit)) ? named.trim() : clauses[index];
  if (after.length) {
    // "University of California, Berkeley": a place right after an "of" name may complete it. After
    // any other name, what starts with a postal city is its address, and so is what runs to a closing
    // country through places alone: a campus, a centre or a name with a digit in it may be another body.
    const next = after[0];
    const qualified = QUALIFIED_NAME.test(normalizeSearchText(name));
    const postal = addressText(next) !== normalizeSearchText(next);
    const place = (clause: string) => {
      const text = normalizeSearchText(clause);
      if (CAMPUS.test(text) || ORGANIZATION_UNIT.test(text)) return false;
      return isStreetAddress(clause) || addressText(clause) !== text || !/\d/u.test(text);
    };
    const placed = postal || (Boolean(countryCode(after[after.length - 1])) && after.slice(0, -1).every(place));
    if (!isStreetAddress(next) && !countryCode(next) && !(placed && !qualified)) return affiliation;
  }
  return name;
}

function nameVariants(institution: Candidate) {
  const acronyms = new Set((institution.acronyms ?? []).map(normalizeSearchText));
  const variants: string[][] = [];
  for (const value of [institution.display_name, ...institution.aliases ?? []]) {
    if (!value || acronyms.has(normalizeSearchText(value))) continue;
    const qualifier = /^(.*\S)\s*\(([^()]+)\)$/u.exec(value);
    for (const form of qualifier && countryCode(qualifier[2]) ? [value, qualifier[1]] : [value]) {
      const tokens = words(form);
      if (tokens[0] === 'the') tokens.shift();
      if (tokens.length && !acronyms.has(tokens.join(' '))) variants.push(tokens);
    }
  }
  return variants;
}

function findSequence(tokens: string[], sequence: string[], from = 0) {
  for (let index = from; index + sequence.length <= tokens.length; index += 1) {
    if (sequence.every((token, offset) => tokens[index + offset] === token)) return index;
  }
  return -1;
}

function locationCode(institution: OpenAlexInstitution) {
  return (institution.country_code || institution.geo?.country_code || '').toUpperCase();
}

/** The registered organizations an affiliation names, chosen from ROR's proposals on the string's own evidence. */
function verifiedInstitutions(affiliation: string, candidates: Candidate[]): PaperInstitution[] {
  // Semicolons and line breaks separate whole affiliations; the other breaks separate clauses within one.
  const clauses = affiliation.split(/[;\n]/u).flatMap((part, group) => part.split(CLAUSE_BREAK)
    .filter(text => text?.trim()).map(text => ({ text, group })));
  const tokens: string[] = [];
  const clauseOf: number[] = [];
  clauses.forEach(({ text }, index) => {
    for (const token of words(text)) { tokens.push(token); clauseOf.push(index); }
  });
  const groupOf = (token: number) => clauses[clauseOf[token]].group;
  // A place is evidence only for the affiliation it is written in, never for another one in the string.
  const countries = new Map<number, Set<string>>();
  for (const { text, group } of clauses) {
    const code = countryCode(text);
    if (code) countries.set(group, (countries.get(group) ?? new Set()).add(code));
  }
  // The city must be named outside the organization's own name: "Pilani" in a name is not a location.
  const cityNamed = (institution: OpenAlexInstitution, start: number, end: number) => {
    const city = words(institution.geo?.city);
    for (let at = findSequence(tokens, city); city.length > 0 && at >= 0; at = findSequence(tokens, city, at + 1)) {
      if (groupOf(at) === groupOf(start) && (at + city.length <= start || at >= end)) return true;
    }
    return false;
  };
  // The record's city among places written after a name, as written or a letter or two apart at its end
  // ("Milano" for Milan). A short first word is a qualifier and needs the next one: "Saint Paul" is not
  // Saint Louis. A shared beginning is not enough either: "North Carolina" is not Northampton. The
  // registry's own additions ("Amherst Center", "Mitaka-shi") and alternatives ("Donostia / San Sebastian") are allowed for.
  const near = (token: string | undefined, part: string) => token === part || (token !== undefined
    && Math.min(token.length, part.length) >= 4 && Math.abs(token.length - part.length) <= 2 && (token.startsWith(part) || part.startsWith(token)));
  const cityWritten = (institution: OpenAlexInstitution, places: Array<{ text: string }>) => String(institution.geo?.city ?? '').split('/').some(name => {
    const city = words(name);
    const needed = city.slice(0, city[0]?.length <= 5 ? 2 : 1);
    return needed.length > 0 && places.some(place => {
      const written = words(addressText(place.text));
      return written.some((_, at) => needed.every((part, offset) => near(written[at + offset], part)));
    });
  });
  // An organization in its own right, as far as its words say.
  const organizationLike = (plain: string) => PRIMARY_ORGANIZATION.test(plain) || STANDALONE_UNIT.test(plain) || HOSPITAL.test(plain);
  const countryAgrees = (institution: OpenAlexInstitution, start: number) => {
    const named = countries.get(groupOf(start));
    const code = locationCode(institution);
    return !named || named.has(code) || named.has(COUNTRY_ALSO.get(code) ?? '');
  };
  // A clause that says where, not who: no organization, unit or company word, and not an acronym.
  const isPlace = ({ text }: { text: string }) => {
    const plain = normalizeSearchText(text);
    // A state or province code. Four capitals or more may be a city ("LYON") or another body ("CNRS"):
    // either way the record's city has to be written beside it.
    const acronym = /^[\p{Lu}\d\s&./-]{2,12}$/u.test(text.trim()) && !/\p{Lu}{4}/u.test(text);
    return /\p{L}/u.test(plain) && !countryCode(text) && !acronym
      && ![PRIMARY_ORGANIZATION, ORGANIZATION_UNIT, INTERNAL_UNIT, LEGAL_FORM].some(kind => kind.test(plain));
  };
  const canonical = (institution: Candidate, name: string[]) => {
    const own = words(institution.display_name?.replace(/\s*\([^()]+\)$/u, ''));
    return (own[0] === 'the' ? own.slice(1) : own).join(' ') === name.join(' ');
  };
  const sameClause = (left: number, right: number) => left >= 0 && right < tokens.length && clauseOf[left] === clauseOf[right];
  const acronymCloses = (institution: Candidate, from: number) => {
    const acronyms = new Set((institution.acronyms ?? []).map(normalizeSearchText));
    const rest = tokens.slice(from, clauseOf.lastIndexOf(clauseOf[from]) + 1);
    return acronyms.has(rest.join(' ')) || rest.every(token => acronyms.has(token));
  };
  const usable = candidates.filter(institution => institution.status === 'active' && normalizeRorId(institution.ror));

  const occurrences: Occurrence[] = [];
  for (const candidate of usable) {
    for (const name of nameVariants(candidate)) {
      for (let start = findSequence(tokens, name); start >= 0; start = findSequence(tokens, name, start + 1)) {
        const end = start + name.length;
        // The name must stand alone: only "the", "and" or "at" may join it to earlier words of its clause.
        let lead = start - 1;
        if (sameClause(lead, start) && tokens[lead] === 'the') lead -= 1;
        if (sameClause(lead, start) && !CONNECTORS.has(tokens[lead])) continue;
        const occurrence: Occurrence = { start, end, candidate };
        // Two organizations joined by "and" in one clause: the words on its other side must be a name too.
        // Before it, or before "at", a department or a laboratory may be the organization's own; an institute or a centre is not.
        if (sameClause(lead, start) && CONNECTORS.has(tokens[lead])
          && organizationLike(tokens.slice(clauseOf.indexOf(clauseOf[start]), lead).join(' '))) occurrence.leader = lead;
        // The record's own acronym may close the clause ("University of the Basque Country UPV/EHU").
        if (sameClause(end - 1, end) && !acronymCloses(candidate, end)) {
          if (tokens[end] !== 'and') continue;
          occurrence.follower = tokens[end + 1] === 'the' ? end + 2 : end + 1;
        }
        // A campus beside the name may be a branch of it, and a name followed by an organization may be
        // that organization's unit ("Institute of Science, Fudan University"): the record's own city must confirm it.
        const group = groupOf(start);
        const [before, after] = [clauseOf[start] - 1, clauseOf[end - 1] + 1].map(index => clauses[index]?.group === group ? clauses[index] : undefined);
        const [previous, next] = [before, after].map(clause => normalizeSearchText(clause?.text ?? ''));
        const unitOfNext = PARENT_ORGANIZATION.test(next) && !PARENT_ORGANIZATION.test(tokens.slice(start, end).join(' '));
        if ((CAMPUS.test(previous) || CAMPUS.test(next) || unitOfNext) && !cityNamed(candidate, start, end)) continue;
        // "University of California, Berkeley": a bare place right after an "of" name may complete the name
        // of another record. A record matched by an alias, as a university system is, needs that place to be its own.
        if (after && !canonical(candidate, name) && QUALIFIED_NAME.test(name.join(' ')) && isPlace(after) && !/\d/u.test(next)
          && !isStreetAddress(after.text)
          && !cityWritten(candidate, clauses.filter((clause, index) => clause.group === group && index > clauseOf[end - 1] && isPlace(clause)))) continue;
        if (!countryAgrees(candidate, start)) continue;
        occurrences.push(occurrence);
      }
    }
  }
  const standing = occurrences.filter(occurrence => (occurrence.follower === undefined || occurrences.some(other => other.start === occurrence.follower))
    && (occurrence.leader === undefined || occurrences.some(other => other.end === occurrence.leader)));
  // A more specific record that this text begins, located where the string says, makes a shorter match doubtful.
  const specific = standing.filter(({ start, end, candidate }) => cityNamed(candidate, start, end) || !usable.some(other => other !== candidate
    && cityNamed(other, start, end) && nameVariants(other).some(name => name.length > end - start
      && tokens.slice(start, end).every((token, offset) => name[offset] === token))));
  // The longest name at a place wins over the names inside it.
  const outermost = specific.filter(occurrence => !specific.some(other => other.start <= occurrence.start && other.end >= occurrence.end
    && other.end - other.start > occurrence.end - occurrence.start));

  const spans = new Map<string, { start: number; end: number; group: Candidate[] }>();
  for (const { start, end, candidate } of outermost.sort((left, right) => left.start - right.start)) {
    const span = spans.get(`${start}:${end}`) ?? { start, end, group: [] };
    span.group.push(candidate);
    spans.set(`${start}:${end}`, span);
  }
  // Every name a record goes by, its acronyms included.
  const namesOf = (records: Candidate[]) => new Set(records.flatMap(candidate => [candidate.display_name, ...candidate.aliases ?? [], ...candidate.acronyms ?? []])
    .map(name => words(name).join(' ')).filter(Boolean));
  const named = new Set(outermost.flatMap(({ start, end }) => [clauseOf[start], clauseOf[end - 1]]));
  const institutions = new Map<string, PaperInstitution>();
  const verified = new Set<number>();
  const accepted = new Set<number>();
  const closing = new Map<number, boolean>();
  const cities = new Set<string>();
  for (const { start, end, group } of spans.values()) {
    const byId = [...new Map(group.map(candidate => [normalizeRorId(candidate.ror), candidate])).values()];
    const inCity = byId.filter(candidate => cityNamed(candidate, start, end));
    const inCountry = byId.filter(candidate => countries.get(groupOf(start))?.has(locationCode(candidate)));
    // Namesakes: the city named decides, then a single country named. ROR's own order or choice never does.
    const pick = byId.length === 1 ? byId[0] : inCity.length === 1 ? inCity[0] : inCity.length === 0 && inCountry.length === 1 ? inCountry[0] : null;
    if (!pick) continue;
    // Places written after the name, up to the next name, must include the record's city, unless the
    // name itself carries it ("University of California, San Diego, La Jolla"): a namesake elsewhere in
    // the same country is another organization. A city the registry files under another spelling ("Wien")
    // is lost to this. A city can be written as a country is ("Kowloon, Hong Kong").
    const next = [...named].filter(index => index > clauseOf[end - 1] && clauses[index].group === groupOf(start)).sort((left, right) => left - right)[0] ?? clauses.length;
    const own = namesOf([pick]);
    // A street may carry another city's name ("Oxford Road, Manchester"), and the record's acronym is not a place.
    const after = clauses.filter((clause, index) => clause.group === groupOf(start) && index > clauseOf[end - 1] && index < next
      && !STREET.test(normalizeSearchText(clause.text)) && !isNumberedStreet(clause.text) && !own.has(words(clause.text).join(' ')));
    const places = after.filter(isPlace);
    const city = words(pick.geo?.city);
    if (places.length > 0 && !cityWritten(pick, after.filter(clause => isPlace(clause) || countryCode(clause.text)))
      && !(city.length > 0 && findSequence(tokens.slice(start, end), city) >= 0)) continue;
    verified.add(groupOf(start));
    for (let clause = clauseOf[start]; clause <= clauseOf[end - 1]; clause += 1) accepted.add(clause);
    closing.set(clauseOf[end - 1], PARENT_ORGANIZATION.test(tokens.slice(start, end).join(' ')));
    if (city.length > 0) cities.add(city.join(' '));
    const id = `https://ror.org/${normalizeRorId(pick.ror)}`;
    if (!institutions.has(id)) institutions.set(id, { id, ror: id, displayName: pick.display_name });
  }
  // The chips replace the affiliation as printed, so none of the affiliations in the string may be
  // left without one, and none is dropped for being one too many.
  const groups = new Set(clauses.map(clause => clause.group));
  for (const group of verified) groups.delete(group);
  if (groups.size > 0 || institutions.size > MAX_CLAUSES) return [];
  // Nor may a chip stand in for another organization of its own affiliation. Before the first verified
  // name, departments, laboratories, centres and institutes are taken as its units; a university, an
  // academy, a hospital or a college of its own is another affiliation. After it, any organization is,
  // by its words or by being one of the records proposed, except the university or academy written right
  // after a unit as its parent; and so is whatever a clause adds with "and".
  const first = new Map<number, number>();
  for (const index of [...accepted].sort((left, right) => right - left)) first.set(clauses[index].group, index);
  const shown = (candidate: Candidate) => institutions.has(`https://ror.org/${normalizeRorId(candidate.ror)}`);
  const kept = namesOf(candidates.filter(shown));
  const proposed = namesOf(candidates.filter(candidate => !shown(candidate)));
  if (clauses.some(({ text, group }, index) => {
    const plain = normalizeSearchText(text);
    // A verified record's own city is a place whatever its words are ("University Park, PA 16802"), its
    // other names are still its own ("(KAIST)"), and a street is a street; "District Hospital" and
    // "No. 6 Hospital" are not addresses.
    if (accepted.has(index) || cities.has(addressText(text)) || kept.has(words(text).join(' '))
      || (isStreetAddress(text) && (!organizationLike(plain) || isNumberedStreet(text) || (STREET.test(plain) && /\d/u.test(plain))))
      // "University Road", "Rue de l'Université": a street named after an organization, without its number.
      || (STREET.test(plain.split(' ').at(-1)!) || (STREET.test(plain.split(' ')[0]) && !HOSPITAL.test(plain)))) return false;
    if (index < first.get(group)!) {
      return PARENT_ORGANIZATION.test(plain) || HOSPITAL.test(plain) || (/\b(?:college|colegio|hochschul\w*|politecnic\w*|polytechni\w*)\b/u.test(plain) && !/^(?:college|colegio) (?:of|de)\b/u.test(plain));
    }
    if (PARENT_ORGANIZATION.test(plain) && !HOSPITAL.test(plain) && closing.get(index - 1) === false) return false;
    // "Canada and Other School": a unit joined to what is not one. "School of Physics and Astronomy" is one unit.
    const [head, ...joined] = plain.split(/\band /u);
    return organizationLike(plain) || proposed.has(words(text).join(' '))
      || (joined.some(part => ORGANIZATION_UNIT.test(part)) && !ORGANIZATION_UNIT.test(head) && !INTERNAL_UNIT.test(head));
  })) return [];
  return [...institutions.values()];
}

async function candidatesFor(affiliation: string) {
  if (active >= MAX_ACTIVE) {
    if (waiting.length >= MAX_WAITING) throw new Error('Affiliation lookup is busy');
    await new Promise<void>(resolve => waiting.push(resolve));
  } else {
    active += 1;
  }
  try {
    return await matchRorAffiliation(affiliation);
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  }
}

function cacheKey(affiliation: string) {
  const key = affiliation.trim();
  return key && affiliation.length <= 1000 ? key : null;
}

export function cachedAffiliationInstitutions(affiliation: string): PaperInstitution[] | undefined {
  const key = cacheKey(affiliation);
  if (!key) return undefined;
  const stored = cache.get(key);
  if (!stored) return undefined;
  cache.delete(key);
  if (Date.now() - stored.at >= CACHE_TTL_MS) return undefined;
  cache.set(key, stored);
  return stored.institutions;
}

// A work can identify some institutions while the fallback rows are still
// resolving. Retain their matches without starting any new registry calls.
export function existingAffiliationMatches(affiliations: string[]) {
  const read = () => affiliations.flatMap(place => cachedAffiliationInstitutions(place) ?? []);
  const pending = affiliations.map(place => requests.get(place.trim())).filter(request => request !== undefined);
  let matches = read();
  return {
    snapshot: () => matches,
    subscribe(listener: () => void) {
      let active = true;
      for (const request of pending) {
        void request.then(found => {
          if (!active || !found.length) return;
          matches = read();
          listener();
        }, () => { /* Keep the institutions already verified. */ });
      }
      return () => { active = false; };
    },
  };
}

export function resolveAffiliationInstitutions(affiliation: string): Promise<PaperInstitution[]> {
  const key = cacheKey(affiliation);
  if (!key) return Promise.resolve([]);
  const cached = cachedAffiliationInstitutions(affiliation);
  if (cached) return Promise.resolve(cached);
  const pending = requests.get(key);
  if (pending) return pending;
  const request = candidatesFor(key).then(candidates => {
    const institutions = verifiedInstitutions(key, candidates);
    cache.set(key, { institutions, at: Date.now() });
    if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
    return institutions;
  }).finally(() => requests.delete(key));
  requests.set(key, request);
  return request;
}
