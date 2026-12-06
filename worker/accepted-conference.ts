import type { Paper } from '../src/models/paper.ts';
import { conferences, rules } from './conference-catalogue.generated.ts';

interface Term {
  text: string;
  match: 'strict' | 'distinct' | 'phrase';
  allowed_before?: string[];
  reject_if_comment_has?: string[];
  only_arxiv_categories?: string[];
  not_arxiv_categories?: string[];
  disambiguation?: { keywords: string[]; arxiv_categories: string[]; default: boolean };
}

export interface Conference {
  id: string;
  label: string;
  name: string;
  workshop?: true;
  symposiumNames?: string[];
  aliases?: string[];
  terms: Term[];
}

type Mark = NonNullable<Paper['acceptedConference']>;
// These formats identify main-conference papers at the listed venues. Elsewhere
// a presentation can belong to a separate, non-archival track.
const allFormats = ['poster', 'oral', 'spotlight'];
const presentationFormatsByConference = new Map<string, readonly string[]>([
  ['S4363606243', allFormats], // NeurIPS
  ['S4306419644', allFormats], // ICML
  ['S4306419637', allFormats], // ICLR
  ['S4210176548', ['oral']], // CVPR
  ['S4363607764', ['oral']], // ICCV
  ['S4306418318', ['oral']], // ECCV
]);

const presentationNote = /^(poster|oral|spotlight)(?: presentation)?$/i;
const acceptancePhrase = /\b(?:accepted\s+(?:and\s+(?:to\s+be\s+)?presented\s+at|by\s+and\s+presented\s+at|to\s+appear\s+(?:in|at)|for\s+(?:publication\s+and\s+presentation|presentation\s+and\s+publication|presentation|publication)\s+(?:at|in)|as\s+(?:an?\s+)?(?:(?:main\s+|regular\s+|full\s+|long\s+)?conference\s+paper|(?:regular|full|long)\s+paper)\s+(?:at|in|to)|(?:as\s+(?:an?\s+)?|for\s+)(oral|spotlight|poster)(?:\s+(?:presentation|paper))?\s+(?:at|in)|paper\s+(?:at|in)|at|to|by|in|into|for|@)|accept\s+by|to\s+appear\s+(?:in|at)|appear(?:s|ed|ing)\s+(?:in|at)|published\s+(?:as\s+(?:a\s+)?(?:main\s+)?conference\s+paper\s+)?(?:in|at):?|accepted(?=\s+(?:\(|(?!at\b|to\b|by\b|in\b|into\b|for\b|on\b|as\b|@|paper\b|version\b|author\b|manuscript\b|and\b)))|presented\s+(?:at|in)|camera[- ]ready\s+(?:for|of)|(oral|spotlight|poster)(?:\s+presentation)?\s+at)\s+/i;
const paperSubject = /^(?:peer[- ]reviewed and )?(?:(?:(?:this|our|the) )?(?:paper|work|article|manuscript) )?(?:has been |was |is |will be |to be )?$/i;
const uncertain = /\b(?:versions?|extend\w*|extensions?|preliminary|earlier|full(?!\s+(?:research\s+)?paper\b)|journal|(?<!peer[- ])review\w*|reject\w*|retract\w*|declin\w*|withdr\w*|not presented|submitted|pending|conditionally)\b/i;

const reject = new RegExp(rules.reject_cues_regex, 'i');
const rejectExceptWorkshop = new RegExp(rules.reject_except_workshop, 'i');
const terms = conferences.flatMap(conference => conference.terms.map(term => {
  const escaped = term.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const boundary = `(?<![A-Za-z0-9@-])${escaped}(?![A-Za-z@])`;
  const ciDistinct = term.match === 'distinct' && term.text.length >= 5;
  const flags = (term.match === 'phrase' || ciDistinct) ? 'i' : '';
  return { conference, term, lower: term.text.toLowerCase(), ciDistinct,
    dated: new RegExp(rules.strict_regex.replace('TERM', () => escaped), flags),
    bare: new RegExp(term.match === 'phrase' ? escaped : boundary, flags) };
}));

const workshopAcronyms = new Set(terms.filter(({ term }) => term.match !== 'phrase').map(({ lower }) => lower + 'w'));

const count = /(?:\d+(?:\s*\+\s*\d+)*|X+)\s*(?:main(?:\s+text)?\s+|total\s+)?(?:pages?|figures?|tables?)(?:\s*(?:total|main(?:\s+(?:paper|text))?))?(?:\s*\([^()]*(?:\d|main|appendi|supplementary|references)[^()]*\))?(?:\s*\+\s*(?:\d+\s*pages?\s*(?:of\s+)?)?(?:appendi(?:x|ces)|supplementary(?:\s+materials?)?))?/i.source;
const countPrefix = new RegExp(`^(?:${count},\\s*)+`, 'i');
const countsOnly = new RegExp(`^(?:${count}(?:(?:,\\s*and\\s+|,\\s*|\\s+and\\s+)${count})*(?:,?\\s*(?:including|plus)\\s+(?:\\d+\\s+pages\\s+of\\s+)?(?:references(?:,|\\s+and)?\\s*)?(?:the\\s+)?(?:appendi(?:x|ces)|supplementary\\s+materials?|checklist|(?:the\\s+)?\\w+\\s+paper\\s+checklist)(?:(?:,\\s*and\\s+|,\\s*|\\s+and\\s+)(?:the\\s+)?(?:appendi(?:x|ces)|supplementary\\s+materials?|checklist|(?:the\\s+)?\\w+\\s+paper\\s+checklist))*)?(?:\\s*\\([^()]*(?:total|main|appendi|supplementary)[^()]*\\))?|(?:includ(?:es|ing)\\s+(?:the\\s+)?(?:supplementary\\s+materials?|appendi(?:x|ces))|main\\s+paper\\s+and\\s+supplementary\\s+materials?))$`, 'i');
const resourceNoun = /(?:source\s+)?code(?:base|\s+repo)?|repo(?:sitory)?|github|models?|weights?|pre-?trained\s+(?:models?|checkpoints?)|trained\s+weights|checkpoints?|benchmarks?|leaderboards?|data(?:set)?s?|project\s+(?:home\s?|web\s?)?(?:page|site)|home\s?page|web\s?page|website|video(?:\s+summary)?|youtube|implementation|supplementary\s+material|experiments?|experimental\s+records?|results?|deployment\s+scripts?|replication\s+(?:package|kit)/.source;
const resourceLabel = new RegExp(`^(?:(?:the|our)\\s+)?(?:${resourceNoun})(?:(?:,\\s*(?:and\\s+)?|\\s+and\\s+|\\/)(?:${resourceNoun}))*(?:\\s+link)?\\b`, 'i');
const labelledLink = new RegExp(`^(?:${resourceNoun})(?:(?:,\\s*(?:and\\s+)?|\\s+and\\s+|\\/)(?:${resourceNoun}))*(?:\\s+link)?\\s*(?::|-)\\s*\\uFFFC$`, 'i');

function isResourceNote(note: string) {
  return note.split(/(?<=\uFFFC)\s+/).every(part => {
    const label = resourceLabel.exec(part);
    if (!label) return false;
    const target = part.slice(label[0].length).trim();
    return /^[:-]\s*GitHub(?:\s+\uFFFC)?$/i.test(target)
      || /^(?:(?:is|are)\s+)?(?:publicly\s+)?(?:(?:available|released)|(?:can be found)|(?:will be released))?\s*(?:(?:at|on|in)\s*)?[:-]?\s*(?:\\url\{)?\uFFFC\}?(?:\s*\(archived at \uFFFC\))?$/i.test(target);
  });
}

const personName = /\p{Lu}[\p{L}\p{M}'’.-]*(?: \p{Lu}[\p{L}\p{M}'’.-]*){0,3}/u.source;
const personList = `${personName}(?:(?:,\\s*|\\s+and\\s+)${personName})+`;
const authorshipNote = new RegExp(
  `^(?:${personName} is the corresponding author|${personList} are co-?corresponding authors|${personList} contributed equally(?: to this work)?|[Bb]oth authors contributed equally(?: to this work)?|[Jj]oint first authors with equal contributions?|[Ee]qual contribution:\\s*${personList})$`,
  'u',
);
const ieeeCopyrightNote = /^(?:(?:\(c\)|©|copyright)\s+(?:19|20)\d{2}\s+IEEE|Personal use of this material is permitted|Permission from IEEE must be obtained for all other uses)$/i;
const harmlessVersionNote = /^(?:(?:v\d+:\s*)?camera[- ]ready(?:\s+author)?\s+version(?:\s+forthcoming)?|initial\s+author\s+version|author'?s?\s+accepted\s+version|accepted\s+version|published\s+version:\s*\uFFFC|this\s+arXiv\s+version\s+includes\s+supplementary\s+material|the\s+definitive\s+version\s+will\s+be\s+available\s+in\s+IEEE\s+Xplore)$/i;
const venueBeforeVerb = /\s+(?:accepted\s+paper|published\s+paper|camera[- ]?ready|\(camera[- ]?ready\))$/i;

function isCorrespondingAuthor(note: string) {
  const name = /^corresponding author:\s*(.+)$/i.exec(note)?.[1];
  if (name && /^\p{Lu}[\p{L}\p{M}'’-]*(?: \p{Lu}[\p{L}\p{M}'’-]*){1,3}$/u.test(name)) return true;
  return authorshipNote.test(note);
}

// An unrecognised subject or a second destination makes the attribution ambiguous.
function arxivDestination(comment: string) {
  let destination: string | undefined;
  const formats: string[] = [];
  for (const sentence of comment.split(/;|(?<!\b(?:Proc|Int|Conf|pp|Vol|No|inc|incl|Sec|Fig|Eq|Dr|Prof|Mr|Ms|St|al|vs|[A-Z]))[.!](?=\s|$)/)) {
    let clause = sentence.trim();
    if (!clause || harmlessVersionNote.test(clause)) continue;
    clause = clause.replace(/\s*\(camera[- ]ready version\)$/i, '').replace(/^camera[- ]ready version,\s*(?=accepted\b)/i, '');
    if (uncertain.test(clause)) return;
    const phrase = acceptancePhrase.exec(clause);
    let venue: string;
    if (phrase) {
      const prefix = clause.slice(0, phrase.index).replace(countPrefix, '');
      if (!paperSubject.test(prefix)) return;
      // A future tense fits publication or presentation, never the decision.
      if (/be $/i.test(prefix) && /^accept/i.test(phrase[0])) return;
      venue = clause.slice(phrase.index + phrase[0].length);
      const linkLabel = /\s+(?:code|project page|website|data):\s*\uFFFC$/i.exec(venue);
      if (linkLabel) venue = venue.slice(0, linkLabel.index);
      const bareUrlTail = /(?:,\s*|:\s*|\s+)\uFFFC$/.exec(venue);
      if (bareUrlTail) venue = venue.slice(0, bareUrlTail.index);
      const comma = venue.indexOf(',');
      if (comma >= 0) {
        const tail = venue.slice(comma + 1).trim();
        if (labelledLink.test(tail) || countsOnly.test(tail)) venue = venue.slice(0, comma).trimEnd();
      }
      const format = phrase[1] || phrase[2];
      if (format) formats.push(format.toLowerCase());
    } else if (/^(?:in\s+)?(?:the\s+)?proceedings of\s/i.test(clause) || /\((?:oral|spotlight|poster)\)$/i.test(clause)) {
      venue = clause;
    } else if (venueBeforeVerb.test(clause)) {
      venue = clause.replace(venueBeforeVerb, '');
    } else {
      if (clause === '\uFFFC' || countsOnly.test(clause) || isResourceNote(clause) || /^equal contribution$/i.test(clause)
        || /^code and data available$/i.test(clause)
        || isCorrespondingAuthor(clause)
        || ieeeCopyrightNote.test(clause)) continue;
      const format = presentationNote.exec(clause);
      if (!format) return;
      formats.push(format[1].toLowerCase());
      continue;
    }
    if (destination === venue) continue;
    if (destination || /[?\uFFFC]/.test(venue)) return;
    destination = venue;
  }
  return destination && { venue: destination, formats };
}

function isOrganisation(token: string) {
  return token.split(/[/-]/).every(part => rules.organisations.includes(part));
}

function eventToken(token: string) {
  return /[a-z][A-Z]|[A-Z]{2}[a-z]|[A-Za-z]\d[A-Za-z]|@/.test(token)
    || (/^[A-Z0-9+-]{3,}$/.test(token) && /[A-Z].*[A-Z]/.test(token) && !rules.plain_uppercase_words.includes(token));
}

function otherEventBefore(prefix: string, term: Term) {
  if (/[([]\s*$/.test(prefix)) return false;
  const tokens = prefix.trimEnd().split(/\s+/);
  while (tokens.length && isOrganisation(tokens.at(-1)!.replace(/^[(),;:]+|[(),;:]+$/g, ''))) tokens.pop();
  if (tokens.at(-1) === 'the' && tokens.at(-2) === 'at') tokens.pop();
  const connector = tokens.at(-1) === 'at' || tokens.at(-1) === '@';
  if (connector) tokens.pop();
  const last = tokens.at(-1);
  if (!last || /[.;:]$/.test(last)) return false;
  const token = last.replace(/^[[\]()"',/]+|[[\]()"',/]+$/g, '').replace(/['’]\d\d$/, '');
  if (isOrganisation(token) || token === term.text || term.allowed_before?.includes(token)) return false;
  return (connector && /^(?:19|20)\d\d$/.test(token)) || eventToken(token);
}

function venueWords(value: string) {
  return value.toLowerCase().replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// OpenAlex often prefixes a proceedings title with the publisher or “Proceedings -”,
// while the author gives just the conference name.
const venuePrefix = /^(?:(?:the|an?|in the proceedings of|in proceedings of|proceedings of|proc of|proc|main conference of|conference track of|main|annual|international|int|intl|computer society|ieee|acm|cvf|rsj)(?: |$))+/;
const edition = /^(?:\d+(?:st|nd|rd|th)?|(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety) )?(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)|eleventh|twelfth|thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|twentieth|thirtieth|fortieth|fiftieth)(?: |$)/;

// The catalogue names a Findings volume "EMNLP Findings" or "Findings of EMNLP". Authors
// also put the year first ("EMNLP 2026 Findings", "EMNLP 2026 (Findings)") or give the
// series title ("Findings of the Association for Computational Linguistics: EMNLP 2026").
function findingsVolume(destination: string) {
  return destination
    .replace(/^((?:the\s+)?[Ff]indings of )the Association for Computational Linguistics(?::\s*(.+)|\s*\(([^()]+)\))$/,
      (_, start: string, titled?: string, bracketed?: string) => start + (titled ?? bracketed))
    .replace(/^((?:the\s+)?[Ff]indings of )the (?=[A-Z]{2})/, '$1')
    .replace(/\b([A-Z][A-Za-z]*(?:-[A-Z][A-Za-z]*)*)(?:[\s'’-]*((?:19|20)\d{2}|['’]\d{2}))?\s*(?:[-,]\s*)?(?:\(\s*[Ff]indings\s*\)|[Ff]indings)$/,
      (_, venue: string, year?: string) => `${venue} Findings${year ? ' ' + year : ''}`);
}

function namesAcceptanceVenue(destination: string, conference: Conference, formats: readonly string[], fullNameOnly = false) {
  const title = conference.name.replace(/^proceedings - /i, '').replace(/\s*\([^()]+\)$/, '').replace(/\/proceedings\b.*/i, '');
  const aliases = conference.terms.map(term => venueWords(term.text));
  const names = new Set([venueWords(title), ...(fullNameOnly ? [] : aliases), ...(conference.aliases ?? []).map(venueWords),
    ...(conference.symposiumNames ?? []).map(venueWords)]);
  if (conference.workshop) {
    names.add(venueWords(title).replace(venuePrefix, '').replace(/ workshop$/, ''));
    names.add(venueWords(title).replace(venuePrefix, '').replace(/^workshop on /, ''));
  }
  for (const name of [...names]) {
    const stripped = name.replace(venuePrefix, '');
    names.add(stripped);
    if (!fullNameOnly) {
      names.add(stripped.replace(/^conference on /, ''));
      names.add(stripped.replace(/^sigsac /, ''));
    }
  }
  names.delete('');
  if (fullNameOnly) {
    for (const n of [...names]) if (n.split(' ').length < 3 || n === 'proceedings') names.delete(n);
  }

  const allowedFormats = presentationFormatsByConference.get(conference.id);
  if (formats.some(format => !allowedFormats?.includes(format))) return false;
  // An acronym may precede its full conference or symposium title in parentheses.
  const expansion = /\s+\((?:\d+(?:st|nd|rd|th) )?([^()]+)\)$/i.exec(destination);
  if (expansion) {
    const words = expansion[1].trim().split(/\s+/);
    while (words.length && isOrganisation(words[0].toUpperCase())) words.shift();
    const fullName = venueWords(words.join(' '));
    const fullStripped = fullName.replace(venuePrefix, '').replace(/ conference$/, '');
    if (conference.symposiumNames?.some(name => venueWords(name) === fullName)
      || (fullName.split(' ').length >= 3 && (names.has(fullName) || names.has(fullStripped)))) {
      destination = destination.slice(0, expansion.index);
    }
  }
  let rest = venueWords(destination).replace(/ (?:as (?:an? )?|for )?(oral|spotlight|poster)(?: presentation)?$/, (suffix, format: string) =>
    allowedFormats?.includes(format) ? '' : suffix);
  rest = rest.replace(/ (?:(?:in|on) the )?main(?: conference(?: track| paper)?| track| paper)?$/, '');
  rest = rest.replace(/ (?:as an? )?(?:(?:main )?conference|long|regular|accepted) paper$/, '');
  if (!names.has(rest)) rest = rest.replace(/ conference(?: papers?| track)?$/, '');
  rest = rest.replace(/ (?:for )?publication$/, '');
  // The archival track renamed in 2026 from Datasets and Benchmarks to Evaluations and Datasets (E&D).
  if (conference.label === 'NeurIPS') {
    rest = rest.replace(/ (?:track on (?:datasets and benchmarks|evaluations? and datasets)|(?:datasets and benchmarks|evaluations? and datasets(?: e and d| ed)?)(?: track)?|e and d(?: track)?|ed track)$/, '');
  }
  if (conference.label.endsWith(' Findings')) rest = rest.replace(/ track$/, '');
  if (conference.workshop) rest = rest.replace(/ workshop$/, '');
  if (conference.label === 'VTC') rest = rest.replace(/\bvtc(?:19|20)\d{2} (spring|fall)$/, 'vtc $1');
  rest = rest.replace(/(?:19\d{2}|20\d{2}|\d{2})$/, '').trimEnd();
  rest = rest.replace(/ (?:(?:in|on) the )?main(?: conference(?: track| paper)?| track| paper)?$/, '');
  const sponsors = conference.terms.flatMap(term => term.allowed_before ?? []).map(venueWords);
  const titleWords = venueWords(title).split(' ');
  const matchesKnown = (value: string) => names.has(value)
    || (!fullNameOnly && (
      (value.startsWith('conference on ') && value.slice(14).includes(' ') && names.has(value.slice(14)))
      || names.has(value.replace(/ conference$/, ''))
    ));
  while (rest) {
    if (matchesKnown(rest)) return true;
    // The full title may be followed by its edition and parenthesised acronym.
    for (const alias of aliases) {
      if (rest.endsWith(' ' + alias)) {
        let before = rest.slice(0, -alias.length - 1).replace(/ \d+$/, '');
        const parts = before.split(' ');
        while (parts.length > 1 && rules.organisations.includes(parts.at(-1)!.toUpperCase())) parts.pop();
        before = parts.join(' ').replace(/ \d+$/, '');
        if (matchesKnown(before)) return true;
      }
    }
    let stripped = rest.replace(venuePrefix, '').replace(edition, '');
    if (conference.workshop) stripped = stripped.replace(/^workshop on /, '');
    if (stripped !== rest) {
      rest = stripped;
      continue;
    }
    const [word, ...tail] = rest.split(' ');
    if (!sponsors.includes(word) && !(rules.organisations.includes(word.toUpperCase()) && titleWords.includes(word))) break;
    rest = tail.join(' ');
  }
  return false;
}

function eventYear(dated: RegExpExecArray | null, term: string) {
  if (!dated) return;
  const digits = dated[0].slice(term.length).match(/\d+$/)![0];
  if (digits.length === 4) return Number(digits);
  // Authors abbreviate the year of modern proceedings, e.g. NIPS'98 or CVPR24.
  return Number(digits) + (Number(digits) >= 70 ? 1900 : 2000);
}

function tieBreak(term: Term, lower: string, category: string) {
  const rule = term.disambiguation;
  if (!rule || rule.keywords.some(word => lower.includes(word))) return 3;
  if (rule.arxiv_categories.includes(category)) return 2;
  return rule.default ? 1 : 0;
}

export function conferenceInText(text: string | null | undefined, category: string | undefined, evidence: 'arxiv-comment' | 'openreview', venueId?: string): Mark | undefined {
  if (!text) return;
  let linkText = '';
  if (evidence === 'arxiv-comment') {
    // Keep a placeholder so a link cannot supply or join parts of a venue.
    let ambiguousLink = false;
    text = text.replace(/\b(?:[a-z][a-z\d+.-]*:\/\/|www\.)\S+/gi, url => {
      try {
        const decoded = decodeURIComponent(url).replace(/openreview\.net\/forum\b/i, 'openreview.net/');
        linkText += ' ' + decoded + ' ' + decoded.replace(/[^\p{L}\p{N}]+/gu, ' ');
      } catch {
        ambiguousLink = true;
      }
      // A run-on comma or semicolon can start a qualifier outside the link.
      if (/[,;]\S/.test(url)) ambiguousLink = true;
      return '\uFFFC' + (url.match(/[.,;!]$/)?.[0] ?? '');
    });
    if (ambiguousLink || reject.test(linkText) || uncertain.test(linkText) || /\b(?:findings|symposium)\b/i.test(linkText)) return;
    if ((text + linkText).toLowerCase().match(/\b[a-z0-9]+w(?=\d{2,4}\b|\b)/g)?.some(token => workshopAcronyms.has(token))) return;
  }
  const rejectText = venueId ? `${text} ${venueId}` : text;
  const lower = text.toLowerCase();
  if (evidence === 'openreview' && uncertain.test(text)) return;
  const commentAndLinks = lower + linkText.toLowerCase();
  const attribution = evidence === 'openreview' ? { venue: text, formats: [] } : arxivDestination(text);
  if (!attribution) return;
  const { formats } = attribution;
  const destination = findingsVolume(attribution.venue);
  const years = new Set(destination.match(/\b(?:19|20)\d{2}\b/g));
  const latestYear = new Date().getUTCFullYear() + 1;
  if (years.size > 1 || [...years].some(year => Number(year) > latestYear)) return;
  const destinationLower = destination.toLowerCase();
  const strictArchive = rules.strict_archives.includes((category ?? '').split('.')[0]);
  if (rejectExceptWorkshop.test(rejectText)) return;
  const mentionsWorkshop = reject.test(rejectText);

  const matchTerms = (allowStrictBare: boolean) => {
    const matches: Array<{ conference: Conference; term: Term; priority: number; start: number; end: number; year?: number }> = [];
    for (const { term, conference, lower: needle, ciDistinct, dated, bare } of terms) {
      if (!destinationLower.includes(needle) || (mentionsWorkshop && !conference.workshop)) continue;
      if (term.match === 'strict' && !strictArchive) continue;
      if (term.only_arxiv_categories && !term.only_arxiv_categories.includes(category ?? '')) continue;
      if (term.not_arxiv_categories?.includes(category ?? '') || term.reject_if_comment_has?.some(value => commentAndLinks.includes(value.toLowerCase()))) continue;
      const withYear = dated.exec(destination);
      const match = withYear ?? ((term.match !== 'strict' || allowStrictBare) ? bare.exec(destination) : null);
      if (!match || otherEventBefore(destination.slice(0, match.index), term)) continue;
      if (ciDistinct && !withYear && !/[A-Z]/.test(match[0])) continue;
      if (allowStrictBare && term.match === 'strict' && !withYear && destination[match.index + term.text.length] === '/') continue;
      const priority = tieBreak(term, lower, category ?? '');
      if (priority) matches.push({ conference, term, priority, start: match.index, end: match.index + term.text.length, year: eventYear(withYear, term.text) });
    }
    return matches.filter(m => !matches.some(other =>
      (other.start <= m.start && other.end >= m.end && other.term.text.length > m.term.text.length)
      || (other.term.text === m.term.text && other.priority > m.priority)));
  };

  // "Findings of ACL 2024" names the Findings proceedings. Two independent
  // venue mentions provide no basis for choosing which accepted this paper.
  let candidates = matchTerms(false);
  // A strict acronym can stand apart from the destination's only year ("the 2026 ACM CCS").
  if (!candidates.length && years.size === 1) candidates = matchTerms(true);
  const termConference = candidates[0]?.conference;
  const firstTermText = candidates[0]?.term.text;
  if (termConference && candidates.some(candidate => candidate.conference.id !== termConference.id)) return;
  let firstConference = termConference;
  if (!firstConference) {
    // Without an acronym, a full title of three words or more can name the venue.
    // "International Conference on X" is another meeting than a catalogued "Conference on X",
    // and a destination longer than any title is not compared with every entry.
    const saysInternational = /\binternational\b/i.test(destination);
    const fullMatches = destination.split(/\s+/).length > 40 ? [] : conferences.filter(conference =>
      !(mentionsWorkshop && !conference.workshop)
      && !(saysInternational && !/\binternational\b/i.test([conference.name, ...(conference.aliases ?? [])].join(' ')))
      && !conference.terms.some(t => t.reject_if_comment_has?.some(v => commentAndLinks.includes(v.toLowerCase())))
      && namesAcceptanceVenue(destination, conference, formats, true));
    if (fullMatches.length === 1) firstConference = fullMatches[0];
  }
  if (!firstConference) return;
  if (/\bsymposium\b/.test(lower)) {
    // A symposium can itself be the catalogued venue (VTS, ISWC).
    const named = firstTermText ? venueWords(lower.replace(`(${firstTermText.toLowerCase()})`, '')) : venueWords(lower);
    if (!firstConference.symposiumNames?.some(name => !/\bsymposium\b/.test(named.replace(venueWords(name), '')))) return;
  }
  if (/\bfindings\b/i.test(text) && !firstConference.label.endsWith(' Findings')) return;
  if (!namesAcceptanceVenue(destination, firstConference, formats)) return;
  const year = candidates.find(candidate => candidate.year)?.year ?? (years.size === 1 ? Number([...years][0]) : undefined);
  if (year && (year > latestYear || (years.size && !years.has(String(year))))) return;
  if (evidence === 'openreview') {
    const venue = /^([^/]+)\.cc\/((?:19|20)\d{2})\/(Conference|Datasets_and_Benchmarks_Track)$/i.exec(venueId ?? '');
    if (!venue || Number(venue[2]) > latestYear || (years.size && !years.has(venue[2])) || (year && year !== Number(venue[2]))
      || !firstConference.terms.some(term => term.text.toLowerCase() === venue[1].toLowerCase())
      || (venue[3] !== 'Conference' && firstConference.label !== 'NeurIPS')) return;
  }
  return { id: firstConference.id, label: firstConference.label, evidence, ...(year && { year }) };
}
