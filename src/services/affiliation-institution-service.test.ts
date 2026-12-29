import assert from 'node:assert/strict';
import test from 'node:test';
import { affiliationDisplayName, cachedAffiliationInstitutions, resolveAffiliationInstitutions } from './affiliation-institution-service.ts';
import { withStubbedFetch } from '../test-support/deadline-harness.ts';

// Synthetic ROR v2 records exercise name and location evidence without relying on particular organizations.
const record = (name: string, { id = '01aaaaa11', city = 'Northbridge', country = 'Canada', code = 'CA', aliases = [] as string[], acronyms = [] as string[], status = 'active' } = {}) => ({
  id: `https://ror.org/${id}`,
  names: [
    { value: name, lang: 'en', types: ['ror_display', 'label'] },
    ...aliases.map(value => ({ value, lang: 'fr', types: ['alias'] })),
    ...acronyms.map(value => ({ value, lang: null, types: ['acronym'] })),
  ],
  locations: [{ geonames_details: { name: city, country_name: country, country_code: code } }],
  status,
  types: ['education'],
});

// The shape of ROR's affiliation matcher response (`GET /v2/organizations?affiliation=`).
const matched = (affiliation: string, organizations: Array<ReturnType<typeof record>>, chosen?: string) => ({
  number_of_results: organizations.length,
  items: organizations.map(organization => ({
    chosen: organization.id === chosen, score: 0.9, matching_type: 'SINGLE SEARCH', substring: affiliation, organization,
  })),
});

const institution = (name: string, id = '01aaaaa11') => ({ id: `https://ror.org/${id}`, ror: `https://ror.org/${id}`, displayName: name });
const affiliationOf = (input: RequestInfo | URL) => new URL(String(input)).searchParams.get('affiliation');

async function resolveWith(source: string, organizations: Array<ReturnType<typeof record>>, chosen?: string) {
  return withStubbedFetch(async () => Response.json(matched(source, organizations, chosen)), () => resolveAffiliationInstitutions(source));
}

test('unresolved display names use source excerpts without requesting or inventing an identity', async () => {
  await withStubbedFetch(async () => { throw new Error('Display labels must not request metadata'); }, async () => {
    for (const [source, expected] of [
      ['ExampleWorks, Northbridge 12345, Canada', 'ExampleWorks'],
      ['Example Devices, Northbridge H1A 2B3, Canada', 'Example Devices'],
      ['Exemple Instruments, Rivière 12345, France', 'Exemple Instruments'],
      ['Optics & Quantum Information Group, The Institute of Mathematical Sciences, C. I. T. Campus, Taramani, Chennai 600113, India', 'The Institute of Mathematical Sciences'],
      ['Homi Bhabha National Institute, Training School Complex, Anushaktinagar, Mumbai 400094, India', 'Homi Bhabha National Institute'],
      ['Department of Physics, Northbridge University, Northbridge 12345, Canada', 'Northbridge University'],
      ['Department of Physics at Connector University, 10 College Road, Northbridge', 'Connector University'],
      ['School of Physics, Example University of Technology, Canada', 'Example University of Technology'],
      ['Digital Lab, Example University', 'Example University'],
      ['Department of Physics at Example University at Westfield, Canada', 'Department of Physics at Example University at Westfield'],
      ['Department of Physics, Northbridge University, Northbridge, NB, Canada', 'Northbridge University'],
      ['Northbridge University, Easton, Canada', 'Northbridge University'],
    ]) assert.equal(affiliationDisplayName(source), expected);
  });
});

test('unresolved display labels preserve multiple organizations and possible name qualifiers', () => {
  for (const source of [
    'First University, Second College, Northbridge, Canada',
    'First University, Northbridge, Canada; ExampleWorks, Southbank, Canada',
    'University of Example, Northbridge, Canada',
    'University of Example, Northbridge 12345, Canada',
    'Department of Physics, University of Example, Northbridge, Canada',
    'Department of Physics, University of Example, Northbridge 12345, Canada',
    'East Campus, Preposed University, Easton, Canada',
    'Department of Physics, Branch University, Easton, East Campus, Canada',
    'Example Instruments, College Haven, Canada',
    'ExampleWorks, Separate Research Center, Canada',
    'ExampleWorks, SecondWorks, Canada',
    'ExampleWorks, Northbridge 12345, SecondWorks',
    'ExampleWorks, 3M, Canada',
    'Department of Energy, ExampleWorks, Northbridge 12345, Canada',
    'Independent Research Center, Central University, Central City 12345, Canada',
    'Northbridge University, 3M, Canada',
    'Northbridge University, Separate Research Center, Easton, Canada',
    'CNRS', 'Unknown place', 'ExampleWorks', 'Example University',
  ]) assert.equal(affiliationDisplayName(source), source);
});

test('one request asks ROR about the whole string and the matched name resolves', async () => {
  const source = 'Department of Physics, Northbridge University, Northbridge, Canada H1A 2B3';
  const asked: Array<string | null> = [];
  await withStubbedFetch(async input => {
    asked.push(affiliationOf(input));
    return Response.json(matched(source, [record('Northbridge University')]));
  }, async () => {
    assert.deepEqual(await resolveAffiliationInstitutions(source), [institution('Northbridge University')]);
    assert.deepEqual(cachedAffiliationInstitutions(source), [institution('Northbridge University')]);
  });
  assert.deepEqual(asked, [source]);
});

test('captured: the city in the string chooses between two registered namesakes', async () => {
  // Captured from api.ror.org on 2026-12-05 for this string, trimmed to its first three items and fields the resolver reads.
  const source = 'Optics & Quantum Information Group, The Institute of Mathematical Sciences, C. I. T. Campus, Taramani, Chennai 600113, India';
  const items = [
    { chosen: false, score: 1, matching_type: 'SINGLE SEARCH', substring: source, organization: {
      id: 'https://ror.org/05e9bn444', status: 'active', types: ['facility', 'funder'],
      names: [{ lang: null, types: ['acronym'], value: 'ICMAT' }, { lang: 'en', types: ['ror_display', 'label'], value: 'Institute of Mathematical Sciences' }, { lang: 'es', types: ['label'], value: 'Instituto de Ciencias Matemáticas' }],
      locations: [{ geonames_details: { name: 'Madrid', country_name: 'Spain', country_code: 'ES' } }],
    } },
    { chosen: false, score: 1, matching_type: 'SINGLE SEARCH', substring: source, organization: {
      id: 'https://ror.org/05078rg59', status: 'active', types: ['facility'],
      names: [{ lang: null, types: ['acronym'], value: 'IMSc' }, { lang: 'en', types: ['ror_display', 'label'], value: 'Institute of Mathematical Sciences' }, { lang: 'en', types: ['alias'], value: 'Matscience' }, { lang: 'hi', types: ['label'], value: 'गणित विज्ञान संस्थान' }],
      locations: [{ geonames_details: { name: 'Chennai', country_name: 'India', country_code: 'IN' } }],
    } },
    { chosen: false, score: 0.94, matching_type: 'SINGLE SEARCH', substring: source, organization: {
      id: 'https://ror.org/05m2qpe10', status: 'active', types: ['facility'],
      names: [{ lang: 'en', types: ['acronym'], value: 'IMS' }, { lang: 'en', types: ['label', 'ror_display'], value: 'Institute for Mathematical Sciences' }],
      locations: [{ geonames_details: { name: 'Singapore', country_name: 'Singapore', country_code: 'SG' } }],
    } },
  ];
  await withStubbedFetch(async () => Response.json({ number_of_results: 10, items }), async () => {
    assert.deepEqual(await resolveAffiliationInstitutions(source), [institution('Institute of Mathematical Sciences', '05078rg59')]);
    // The country alone separates them as well; with no location the namesakes stay unresolved.
    assert.deepEqual(await resolveAffiliationInstitutions('The Institute of Mathematical Sciences, Spain'), [institution('Institute of Mathematical Sciences', '05e9bn444')]);
    assert.deepEqual(await resolveAffiliationInstitutions('The Institute of Mathematical Sciences'), []);
  });
});

test('a leading article, "&", trailing acronyms and country qualifiers do not hide a registered name', async () => {
  for (const [source, organization, name] of [
    ['The Northbridge University, Northbridge, Canada', record('Northbridge University'), 'Northbridge University'],
    ['Department of Physics, The Northbridge University', record('The Northbridge University'), 'The Northbridge University'],
    ['Optics & Photonics Institute, Northbridge, Canada', record('Optics and Photonics Institute'), 'Optics and Photonics Institute'],
    ['Northbridge Institute for Advanced Research (NIAR), 10 Main Street, Northbridge, Canada', record('Northbridge Institute for Advanced Research', { acronyms: ['NIAR'] }), 'Northbridge Institute for Advanced Research'],
    ['Northbridge Institute for Advanced Research (NIAR), Canada', record('Northbridge Institute for Advanced Research (NIAR)'), 'Northbridge Institute for Advanced Research (NIAR)'],
    ['ExampleWorks, 10 Main Street, Northbridge, Canada', record('ExampleWorks (Canada)'), 'ExampleWorks (Canada)'],
    ['University of Example UoE/EU, Canada', record('University of Example', { acronyms: ['UoE', 'EU'] }), 'University of Example'],
    ['NIAR - Northbridge Institute for Advanced Research, Canada', record('Northbridge Institute for Advanced Research'), 'Northbridge Institute for Advanced Research'],
  ] as const) assert.deepEqual(await resolveWith(source, [organization]), [institution(name)], source);
});

test('a name that continues into a longer name in its clause is not that organization', async () => {
  for (const [source, organization] of [
    ['Northbridge University of Electronic Science and Technology, Northbridge, Canada', record('Northbridge University')],
    ['Quantum Motion, 4 Main Street, Northbridge, Canada', record('Quantum', { city: 'Northbridge' })],
    ['Institute of Physics and Technology, Northbridge, Canada', record('Institute of Physics')],
    ['Example Industries Inc., 42 Queen’s College Road, Northbridge, ON, Canada', record('Queen’s College')],
    ['Department of Physics, University of Example at Westfield, Canada', record('University of Example')],
  ] as const) assert.deepEqual(await resolveWith(source, [organization]), [], source);
});

test('a country the string names must be the record’s, in its common written forms', async () => {
  for (const source of ['Country University, Northbridge, USA', 'Country University, Northbridge, Deutschland', 'Country University, Rivière, France 12345']) {
    assert.deepEqual(await resolveWith(source, [record('Country University')]), [], source);
  }
  for (const [source, city, country, code] of [
    ['School of Science, Country University, Beijing, 102206, P. R. China', 'Beijing', 'China', 'CN'],
    ['Country University, Shenzhen, People’s Republic of China', 'Shenzhen', 'China', 'CN'],
    ['Department of Mathematics, Country University, Seoul 03722, Republic of Korea', 'Seoul', 'South Korea', 'KR'],
    ['Country University, Boston, MA 02138, USA', 'Boston', 'United States', 'US'],
    ['Country University, Kowloon, Hong Kong, China', 'Hong Kong', 'Hong Kong', 'HK'],
    ['Country University, Oxford OX2 6GG, UK', 'Oxford', 'United Kingdom', 'GB'],
  ] as const) assert.deepEqual(await resolveWith(source, [record('Country University', { city, country, code })]), [institution('Country University')], source);
});

test('ROR’s choice is a proposal: a chosen record whose name the string lacks is rejected', async () => {
  const wrong = record('Northbridge Department of State', { id: '02bbbbb22' });
  assert.deepEqual(await resolveWith('Department of Statistics', [wrong], wrong.id), []);
  assert.deepEqual(await resolveWith('Laboratory for Particle Physics, Example University, Northbridge, Canada',
    [record('International Research Laboratory in Particle Physics', { id: '02bbbbb22' })], 'https://ror.org/02bbbbb22'), []);
});

test('ROR’s choice never settles namesakes: the city named does, then the one country named', async () => {
  const first = record('Common University', { city: 'Westfield' });
  const second = record('Common University', { id: '02bbbbb22', city: 'Eastfield' });
  assert.deepEqual(await resolveWith('Common University, Canada', [first, second], second.id), []);
  assert.deepEqual(await resolveWith('Common University, Eastfield, Canada', [first, second], first.id), [institution('Common University', '02bbbbb22')]);
  const abroad = record('Common University', { id: '02bbbbb22', city: 'Eastfield', country: 'France', code: 'FR' });
  assert.deepEqual(await resolveWith('Physics, Common University, Canada', [first, abroad], abroad.id), [institution('Common University')]);
});

test('a place the string names must not contradict the one record proposed', async () => {
  const abroad = record('National University', { city: 'Westfield', country: 'United States', code: 'US' });
  // No country to agree with: the places written after the name have to include the record's own.
  assert.deepEqual(await resolveWith('Department of Physics, National University, Eastfield', [abroad]), []);
  assert.deepEqual(await resolveWith('Department of Physics, National University, Westfield', [abroad]), [institution('National University')]);
  assert.deepEqual(await resolveWith('National University', [abroad]), [institution('National University')]);
  // A country that agrees does not make another city the record's.
  assert.deepEqual(await resolveWith('Department of Physics, National University, Eastfield, USA', [abroad]), []);
  assert.deepEqual(await resolveWith('Department of Physics, National University, 12 Main Street, Westfield, NB 12345, USA', [abroad]), [institution('National University')]);
  // A company's legal form is not a place.
  assert.deepEqual(await resolveWith('Example Instruments, Inc., USA', [record('Example Instruments', { country: 'United States', code: 'US' })]), [institution('Example Instruments')]);
  // A system matched by its alias is not the campus a bare place names after it, even in the same country.
  const system = record('University of Example System', { aliases: ['University of Example'], city: 'Capital' });
  assert.deepEqual(await resolveWith('Department of Physics, University of Example, Westfield, NB 12345, Canada', [system]), []);
  assert.deepEqual(await resolveWith('Department of Physics, University of Example, Capital, NB 12345, Canada', [system]), [institution('University of Example System')]);
  // A city in another spelling is not known to be the record's, even when the name carries it.
  assert.deepEqual(await resolveWith('Institute of Analysis, TU Nordbrücke, Hauptstraße 8, 1040 Nordbrücke, Canada', [record('TU Nordbrücke')]), []);
  // A name that carries the record's own city keeps a district written after it.
  assert.deepEqual(await resolveWith('Department of Physics, University of Example, Northbridge, Uptown, NB 12345, Canada', [record('University of Example, Northbridge')]),
    [institution('University of Example, Northbridge')]);
  // A word of the department or of the name is not the record's city.
  const park = record('Example State University', { city: 'University Park', country: 'United States', code: 'US' });
  assert.deepEqual(await resolveWith('Department of Physics, Example State University, Erie, PA 16563, USA', [park]), []);
  assert.deepEqual(await resolveWith('Department of Physics, Example State University, University Park, PA 16802, USA', [park]), [institution('Example State University')]);
  // Nor is a city that only begins like it, a street named after it, or a city in capitals an acronym.
  const hospital = (city: string) => [record('Saint Example Hospital', { city, country: 'United States', code: 'US' })];
  assert.deepEqual(await resolveWith('Saint Example Hospital, Saint Paul, MN, USA', hospital('Saint Louis')), []);
  assert.deepEqual(await resolveWith('Saint Example Hospital, Durham, North Carolina, USA', hospital('Northampton')), []);
  assert.deepEqual(await resolveWith('Saint Example Hospital, Oxford Road, Manchester, USA', hospital('Oxford')), []);
  assert.deepEqual(await resolveWith('Saint Example Hospital, EASTFIELD, USA', hospital('Westfield')), []);
  assert.deepEqual(await resolveWith('Saint Example Hospital, LYON, USA', hospital('Westfield')), []);
  assert.deepEqual(await resolveWith('Saint Example Hospital, WESTFIELD, NB 12345, USA', hospital('Westfield')), [institution('Saint Example Hospital')]);
  assert.deepEqual(await resolveWith('Saint Example Hospital, 12 Oxford Road, Saint Louis, MO 63110, USA', hospital('Saint Louis')), [institution('Saint Example Hospital')]);
  // The registry's own forms of a city: a suffix, or two names for it.
  assert.deepEqual(await resolveWith('Saint Example Hospital, 2-21-1 Osawa, Mitaka, Tokyo 181-8588, USA', hospital('Mitaka-shi')), [institution('Saint Example Hospital')]);
  assert.deepEqual(await resolveWith('Saint Example Hospital, 20018 San Sebastián, USA', hospital('Donostia / San Sebastian')), [institution('Saint Example Hospital')]);
  // Places written after a later organization are that organization's.
  const institute = record('Institute of Example Physics', { id: '02bbbbb22' });
  assert.deepEqual(await resolveWith('Institute of Example Physics, Westfield, Northbridge University, Northbridge, Canada', [institute, record('Northbridge University')]),
    [institution('Northbridge University')]);
});

test('location evidence comes from the affiliation the name stands in', async () => {
  const home = record('Saint Example College', { city: 'Westfield' });
  const abroad = record('Saint Example College', { id: '02bbbbb22', city: 'Eastfield', country: 'France', code: 'FR' });
  const other = record('Example University', { id: '03ccccc33' });
  // "Canada" belongs to the second affiliation and cannot choose between the namesakes of the first.
  assert.deepEqual(await resolveWith('Saint Example College; Department of Physics, Example University, Canada', [home, abroad, other]), []);
  assert.deepEqual(await resolveWith('Saint Example College, Canada; Department of Physics, Example University, Canada', [home, abroad, other]),
    [institution('Saint Example College'), institution('Example University', '03ccccc33')]);
});

test('every organization named in one string resolves once, in order', async () => {
  const lab = record('Northbridge Magnetic Field Laboratory', { id: '02bbbbb22' });
  const university = record('Northbridge University');
  const college = record('Southbank College', { id: '03ccccc33', city: 'Southbank' });
  assert.deepEqual(await resolveWith('School of Physics and Northbridge Magnetic Field Laboratory, Northbridge University, Northbridge, Canada', [university, lab]),
    [institution('Northbridge Magnetic Field Laboratory', '02bbbbb22'), institution('Northbridge University')]);
  assert.deepEqual(await resolveWith('Northbridge University and Southbank College', [college, university]),
    [institution('Northbridge University'), institution('Southbank College', '03ccccc33')]);
  assert.deepEqual(await resolveWith('Southbank College, Canada; Northbridge University, Northbridge, Canada; Southbank College', [university, college]),
    [institution('Southbank College', '03ccccc33'), institution('Northbridge University')]);
});

test('a registered name with a comma wins over the shorter name inside it', async () => {
  const system = record('University of Example System', { aliases: ['University of Example'] });
  const campus = record('University of Example, Westfield', { id: '02bbbbb22', city: 'Westfield' });
  assert.deepEqual(await resolveWith('Department of Astronomy, University of Example, Westfield, CA 94720, USA', [system, campus].map(item => ({
    ...item, locations: [{ geonames_details: { ...item.locations[0].geonames_details, country_name: 'United States', country_code: 'US' } }],
  }))), [institution('University of Example, Westfield', '02bbbbb22')]);
});

test('a campus or a more specific record named by its city keeps a parent from standing in for it', async () => {
  // A campus clause beside the name needs the record's own city outside the name.
  assert.deepEqual(await resolveWith('Campus University, East Campus, Easton, Canada', [record('Campus University')]), []);
  assert.deepEqual(await resolveWith('Example Institute, North Campus, Northbridge, Canada', [record('Example Institute')]), [institution('Example Institute')]);
  // A city inside the registered name ("…, Pilani, Hyderabad Campus") is not where the campus is.
  assert.deepEqual(await resolveWith('Example Institute, Northbridge, Westfield Campus, Westfield, Canada',
    [record('Example Institute, Northbridge')]), []);
  // "University of Example, Westfield" when ROR also proposes "University of Example at Westfield".
  const system = record('University of Example System', { aliases: ['University of Example'], city: 'Capital' });
  const branch = record('University of Example at Westfield', { id: '02bbbbb22', city: 'Westfield' });
  assert.deepEqual(await resolveWith('Department of Physics, University of Example, Westfield, 200 Main Street, Westfield, Canada', [system, branch], system.id), []);
});

test('a name followed by its university needs the record’s own city', async () => {
  const generic = record('Institute of Science', { city: 'Elsewhere' });
  assert.deepEqual(await resolveWith('Institute of Science, Northbridge University, Northbridge, Canada', [generic]), []);
  assert.deepEqual(await resolveWith('Institute of Science, Northbridge University, Elsewhere, Canada', [generic]), [institution('Institute of Science')]);
});

test('inactive records and acronym-only names remain unresolved', async () => {
  for (const [source, organization] of [
    ['Retired University, Canada', record('Retired University', { status: 'inactive' })],
    ['Acronym Academy, Canada', record('Another Academy', { acronyms: ['Acronym Academy'] })],
    ['XYZ, Northbridge, Canada', record('Example Research Organization', { acronyms: ['XYZ'] })],
    ['Northton University, Canada', record('University of Northton')],
  ] as const) assert.deepEqual(await resolveWith(source, [organization]), [], source);
  assert.deepEqual(await resolveWith('Invalid University, Canada', [{ ...record('Invalid University'), id: 'not-a-ror-id' }]), []);
});

test('affiliations beyond the input bound are not sent', async () => {
  await withStubbedFetch(async () => { throw new Error('Out-of-bounds affiliations must not be queried'); }, async () => {
    assert.deepEqual(await resolveAffiliationInstitutions(`Long University, ${'x'.repeat(1000)}`), []);
    assert.deepEqual(await resolveAffiliationInstitutions('   '), []);
  });
});

test('chips never stand in for an affiliation they leave out', async () => {
  // Synthetic: the chips replace the printed affiliation, so one affiliation without a verified name keeps the whole string.
  const source = 'Unregistered Research Center, Other City, USA; Verified University, Northbridge, Canada';
  assert.deepEqual(await resolveWith(source, [record('Verified University')]), []);
  const names = ['A University', 'B Institute', 'C College', 'D Hospital'];
  const records = names.map((name, index) => record(name, { id: `0${index}aaaaa11` }));
  assert.deepEqual(await resolveWith(names.slice(0, 3).join('; '), records), names.slice(0, 3).map((name, index) => institution(name, `0${index}aaaaa11`)));
  assert.deepEqual(await resolveWith(names.join('; '), records), []);
  // Within one affiliation too: a university that is not the verified name's parent, and an organization added with "and".
  const verified = [record('Verified University')];
  assert.deepEqual(await resolveWith('Unregistered University, Other City, Verified University, Northbridge, Canada', verified), []);
  assert.deepEqual(await resolveWith('Unregistered Institute and Verified University, Northbridge, Canada', verified), []);
  assert.deepEqual(await resolveWith('Verified University, Northbridge, Canada, and Other Hospital, Southbank, Canada', verified), []);
  assert.deepEqual(await resolveWith('Unregistered Research Center and Verified University, Northbridge, Canada', verified), []);
  // After the verified name, any other organization is one, however the string joins it.
  for (const source of [
    'Verified University, Northbridge, Canada, Other Hospital, Southbank, Canada',
    'Verified University, Northbridge, Canada and Other Hospital, Southbank, Canada',
    'Verified University, Other Research Center, Northbridge, Canada',
    'Verified University, Unregistered University, Northbridge, Canada',
    'Verified University (Other Hospital), Northbridge, Canada',
    'Verified University, Northbridge District Hospital, Northbridge, Canada',
    'Other Hospital at Verified University, Northbridge, Canada',
    'Department of Surgery, Other General Hospital, Verified University, Northbridge, Canada',
    'Other College, Verified University, Northbridge, Canada',
    'Verified University, Example Clinic, Northbridge, Canada',
    'Verified University, Via Example Hospital, Northbridge, Canada',
  ]) assert.deepEqual(await resolveWith(source, verified), [], source);
  for (const source of ['Verified Institute, Universitätsklinikum Northbridge, Northbridge, Canada', 'Verified Institute, Northbridge University Medical Center, Northbridge, Canada']) {
    assert.deepEqual(await resolveWith(source, [record('Verified Institute')]), [], source);
  }
  assert.deepEqual(await resolveWith('Verified University, School of Physics and Astronomy, 42 College Road, Northbridge, Canada', verified), [institution('Verified University')]);
  for (const source of ['Verified University, Department of Clinical Sciences, Northbridge, Canada', 'Verified University, School of Hospitality Management, Northbridge, Canada',
    'Verified University, University Road, Northbridge, Canada']) assert.deepEqual(await resolveWith(source, verified), [institution('Verified University')], source);
  // A record ROR proposed and the string names, but that could not be verified, is not hidden either.
  const agency = record('National Research Agency', { id: '02bbbbb22', acronyms: ['NRA'], city: 'Capital' });
  assert.deepEqual(await resolveWith('Verified University, NRA, Northbridge, Canada', [...verified, agency]), []);
  // The verified record's own acronym and a college of the university are not other organizations.
  assert.deepEqual(await resolveWith('Verified University (VU), Northbridge, Canada', [record('Verified University', { acronyms: ['VU'] })]), [institution('Verified University')]);
  assert.deepEqual(await resolveWith('College of Physics, Verified University, Northbridge, Canada', verified), [institution('Verified University')]);
  // A university hospital after a verified unit is not that unit's parent.
  assert.deepEqual(await resolveWith('Verified Institute, Northbridge University Hospital, Northbridge, Canada', [record('Verified Institute')]), []);
  // Units of the verified organization, before it or after it, are not other affiliations, nor is the
  // university or academy written right after a verified unit.
  assert.deepEqual(await resolveWith('Quantum Center and Department of Chemistry, Verified University, Northbridge, Canada', verified), [institution('Verified University')]);
  assert.deepEqual(await resolveWith('Verified University, School of Medicine, Northbridge, Canada', verified), [institution('Verified University')]);
  assert.deepEqual(await resolveWith('Verified Institute, Unregistered Academy of Sciences, Northbridge, Canada', [record('Verified Institute')]), [institution('Verified Institute')]);
});

test('cache keys keep the string’s punctuation', async () => {
  const source = 'Verified Research Center; Verified University, Northbridge, Canada';
  const verified = [institution('Verified Research Center', '02bbbbb22'), institution('Verified University')];
  assert.deepEqual(await resolveWith(source, [record('Verified University'), record('Verified Research Center', { id: '02bbbbb22' })]), verified);
  assert.deepEqual(cachedAffiliationInstitutions(source), verified);
  assert.equal(cachedAffiliationInstitutions(source.replace(';', ',')), undefined);
});

test('concurrent requests coalesce and expired positive or unresolved caches are revalidated', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  const source = 'Refresh University, Northbridge, Canada';
  await withStubbedFetch(async () => {
    calls += 1;
    return Response.json(matched(source, calls === 1 ? [] : [record('Refresh University')]));
  }, async () => {
    assert.deepEqual(await Promise.all([resolveAffiliationInstitutions(source), resolveAffiliationInstitutions(source)]), [[], []]);
    assert.equal(calls, 1);
    assert.deepEqual(cachedAffiliationInstitutions(source), []);
    now += 11 * 60 * 1000;
    assert.equal(cachedAffiliationInstitutions(source), undefined);
    assert.deepEqual(await resolveAffiliationInstitutions(source), [institution('Refresh University')]);
    now += 11 * 60 * 1000;
    assert.equal(cachedAffiliationInstitutions(source), undefined);
    assert.deepEqual(await resolveAffiliationInstitutions(source), [institution('Refresh University')]);
    assert.equal(calls, 3);
  });
});

test('provider failures are not remembered as unresolved institutions', async () => {
  let calls = 0;
  const source = 'Retry University, Canada';
  await withStubbedFetch(async () => {
    calls += 1;
    return calls === 1 ? new Response('Unavailable', { status: 503 }) : Response.json(matched(source, [record('Retry University')]));
  }, async () => {
    await assert.rejects(resolveAffiliationInstitutions(source), /ROR Error: 503/);
    assert.equal(cachedAffiliationInstitutions(source), undefined);
    assert.deepEqual(await resolveAffiliationInstitutions(source), [institution('Retry University')]);
  });
  assert.equal(calls, 2);
});

test('network concurrency and pending work stay bounded and overload remains retryable', async () => {
  const held: Array<() => void> = [];
  let activeRequests = 0;
  let maximum = 0;
  let calls = 0;
  await withStubbedFetch(async () => {
    calls += 1;
    activeRequests += 1;
    maximum = Math.max(maximum, activeRequests);
    return new Promise<Response>(resolve => held.push(() => { activeRequests -= 1; resolve(Response.json({ items: [] })); }));
  }, async () => {
    const pending = Promise.allSettled(Array.from({ length: 30 }, (_, index) => resolveAffiliationInstitutions(`Queued University ${index}, Canada`)));
    let settled = false;
    void pending.then(() => { settled = true; });
    while (!settled) {
      await new Promise(resolve => setImmediate(resolve));
      held.splice(0).forEach(answer => answer());
    }
    const results = await pending;
    const rejected = results.flatMap((result, index) => result.status === 'rejected' ? [index] : []);
    assert.ok(maximum > 1 && maximum <= 3, `at most three requests at once, saw ${maximum}`);
    assert.equal(calls, 30 - rejected.length, 'a rejected lookup sends nothing');
    assert.ok(rejected.length > 0, 'a full queue refuses work instead of growing');
    const retry = `Queued University ${rejected[0]}, Canada`;
    assert.equal(cachedAffiliationInstitutions(retry), undefined);
    const retried = resolveAffiliationInstitutions(retry);
    await new Promise(resolve => setImmediate(resolve));
    held.splice(0).forEach(answer => answer());
    assert.deepEqual(await retried, []);
  });
});
